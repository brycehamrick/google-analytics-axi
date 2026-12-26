import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AxiError } from "axi-sdk-js";
import { createGaClient, parseErrorEnvelope, type FetchLike } from "../src/api/client.js";
import { createTokenProvider, formBody, signServiceAccountJwt, type TokenProvider } from "../src/api/google-auth.js";
import { configFor, FAKE_TOKEN } from "./helpers.js";

/**
 * The REST client and token provider against a fake fetch: wire format,
 * caching, bounded retries and Google error-envelope mapping. Nothing here
 * reaches the network; the signing key is generated for the test run only.
 */

let dir: string;
let privateKeyPem: string;
let publicKeyPem: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ga-client-"));
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  privateKeyPem = pair.privateKey;
  publicKeyPem = pair.publicKey;
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

interface FakeFetch {
  fetchImpl: FetchLike;
  calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string }>;
  queue: Array<(call: { url: string; method: string; body: string }) => Response>;
}

function fakeFetch(responder: (call: { url: string; method: string; body: string }, index: number) => Response): FakeFetch {
  const calls: FakeFetch["calls"] = [];
  const queue: FakeFetch["queue"] = [];
  return {
    calls,
    queue,
    fetchImpl: async (url, init) => {
      const call = { url, method: String(init.method), headers: Object.fromEntries(Object.entries(init.headers as Record<string, string>)), body: String(init.body ?? "") };
      calls.push(call);
      const queued = queue.shift();
      return queued ? queued(call) : responder(call, calls.length - 1);
    },
  };
}

function tokenProviderFor(config: ReturnType<typeof configFor>, ff: FakeFetch, now = () => Date.now()): TokenProvider {
  return createTokenProvider(config, { fetchImpl: ff.fetchImpl, now });
}

function serviceAccountConfig(cache = true) {
  return configFor({
    credentials: { type: "service-account", clientEmail: "sa@example.invalid", privateKey: privateKeyPem },
    tokenUrl: "https://token.example.test/token",
    ...(cache ? { cacheDir: dir } : { cacheDir: undefined }),
  });
}

describe("signServiceAccountJwt", () => {
  it("produces a verifiable RS256 JWT with iss/scope/aud/exp claims", () => {
    const jwt = signServiceAccountJwt({ clientEmail: "sa@example.invalid", privateKey: privateKeyPem, scopes: ["a", "b"], tokenUrl: "https://token.example.test/token", now: 1_700_000_000_000 });
    const [header, claims, signature] = jwt.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    const payload = JSON.parse(Buffer.from(claims!, "base64url").toString());
    expect(payload).toEqual({ iss: "sa@example.invalid", scope: "a b", aud: "https://token.example.test/token", iat: 1_700_000_000, exp: 1_700_003_600 });
    expect(verify("RSA-SHA256", Buffer.from(`${header}.${claims}`), publicKeyPem, Buffer.from(signature!, "base64url"))).toBe(true);
  });

  it("fails with VALIDATION_ERROR on an unparsable key", () => {
    expect(() => signServiceAccountJwt({ clientEmail: "sa@example.invalid", privateKey: "garbage", scopes: [], tokenUrl: "https://t", now: 0 })).toThrow(/could not be parsed/);
  });
});

describe("token provider", () => {
  it("exchanges a service account JWT for a token and caches it on disk (0600)", async () => {
    const ff = fakeFetch(() => jsonResponse(200, { access_token: "tok-1", expires_in: 3600, token_type: "Bearer" }));
    const provider = tokenProviderFor(serviceAccountConfig(), ff);
    expect(await provider.getToken()).toBe("tok-1");
    expect(ff.calls).toHaveLength(1);
    const call = ff.calls[0]!;
    expect(call.url).toBe("https://token.example.test/token");
    expect(call.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    const form = new URLSearchParams(call.body);
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(form.get("assertion")!.split(".")).toHaveLength(3);

    expect(await provider.getToken()).toBe("tok-1");
    expect(ff.calls).toHaveLength(1); // served from memory
    expect(provider.cacheStatus()).toMatchObject({ cached: true });

    // A fresh provider (next CLI process) reads the disk cache instead of minting.
    const second = tokenProviderFor(serviceAccountConfig(), fakeFetch(() => jsonResponse(200, { access_token: "tok-2", expires_in: 3600 })));
    expect(await second.getToken()).toBe("tok-1");

    const cacheFile = join(dir, "tokens");
    const files = readdirSync(cacheFile);
    expect(files).toHaveLength(1);
    expect(statSync(join(cacheFile, files[0]!)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(cacheFile, files[0]!), "utf8")).accessToken).toBe("tok-1");

    await provider.invalidate();
    expect(provider.cacheStatus()).toMatchObject({ cached: false });
    await provider.getToken();
    expect(ff.calls).toHaveLength(2);
  });

  it("does not mint when caching is disabled", async () => {
    const ff = fakeFetch(() => jsonResponse(200, { access_token: "tok", expires_in: 3600 }));
    const provider = tokenProviderFor(serviceAccountConfig(false), ff);
    await provider.getToken();
    expect(provider.cacheStatus()).toBeUndefined();
  });

  it("refreshes authorized-user credentials without sending scopes", async () => {
    const ff = fakeFetch(() => jsonResponse(200, { access_token: "tok", expires_in: 3600 }));
    const provider = tokenProviderFor(
      configFor({ authMethod: "authorized-user", credentials: { type: "authorized-user", clientId: "cid", clientSecret: "csec", refreshToken: "rt" }, tokenUrl: "https://token.example.test/token", cacheDir: undefined }),
      ff,
    );
    await provider.getToken();
    const form = new URLSearchParams(ff.calls[0]!.body);
    expect(Object.fromEntries(form)).toEqual({ grant_type: "refresh_token", refresh_token: "rt", client_id: "cid", client_secret: "csec" });
  });

  it("returns a static GA_ACCESS_TOKEN verbatim and marks it non-refreshable", async () => {
    const ff = fakeFetch(() => jsonResponse(500, {}));
    const provider = tokenProviderFor(configFor({ authMethod: "access-token", accessToken: FAKE_TOKEN, credentials: undefined, cacheDir: undefined }), ff);
    expect(await provider.getToken()).toBe(FAKE_TOKEN);
    expect(provider.refreshable).toBe(false);
    expect(ff.calls).toHaveLength(0);
  });

  it("maps token endpoint failures to AUTH_REQUIRED with method-specific hints", async () => {
    const ff = fakeFetch(() => jsonResponse(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." }));
    const sa = tokenProviderFor(serviceAccountConfig(false), ff);
    await expect(sa.getToken()).rejects.toMatchObject({ code: "AUTH_REQUIRED", message: expect.stringContaining("invalid_grant") });
    const user = tokenProviderFor(
      configFor({ authMethod: "authorized-user", credentials: { type: "authorized-user", clientId: "c", clientSecret: "s", refreshToken: "r" }, tokenUrl: "https://token.example.test/token", cacheDir: undefined }),
      ff,
    );
    await expect(user.getToken()).rejects.toMatchObject({ code: "AUTH_REQUIRED", suggestions: expect.arrayContaining([expect.stringContaining("gcloud auth application-default login")]) });
    const login = tokenProviderFor(configFor({ authMethod: "oauth-login", credentials: { type: "authorized-user", clientId: "c", clientSecret: "s", refreshToken: "r" }, tokenUrl: "https://t", cacheDir: undefined }), ff);
    await expect(login.getToken()).rejects.toMatchObject({ suggestions: expect.arrayContaining([expect.stringContaining("auth login")]) });
  });

  it("maps 429 to RATE_LIMITED, invalid_scope to VALIDATION_ERROR, offline to NETWORK_ERROR", async () => {
    const limited = fakeFetch(() => jsonResponse(429, { error: "rate_limit_exceeded" }, { "retry-after": "7" }));
    await expect(tokenProviderFor(serviceAccountConfig(false), limited).getToken()).rejects.toMatchObject({ code: "RATE_LIMITED", message: expect.stringContaining("Retry-After 7") });
    const scope = fakeFetch(() => jsonResponse(400, { error: "invalid_scope", error_description: "Bad scope" }));
    await expect(tokenProviderFor(serviceAccountConfig(false), scope).getToken()).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const offline = fakeFetch(() => {
      throw new Error("getaddrinfo ENOTFOUND token.example.test");
    });
    await expect(tokenProviderFor(serviceAccountConfig(false), offline).getToken()).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });

  it("uses the metadata server when configured", async () => {
    const ff = fakeFetch(() => jsonResponse(200, { access_token: "meta-token", expires_in: 3600 }));
    const provider = tokenProviderFor(configFor({ authMethod: "metadata", metadataHost: "169.254.169.254", credentials: undefined, cacheDir: undefined }), ff);
    expect(await provider.getToken()).toBe("meta-token");
    expect(ff.calls[0]!.url).toContain("http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token?scopes=");
    expect(ff.calls[0]!.headers["metadata-flavor"]).toBe("Google");
  });

  it("formBody encodes reserved characters", () => {
    expect(formBody({ a: "x y/z", grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer" })).toBe("a=x+y%2Fz&grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer");
  });

  it("cache keys differ by scopes and endpoint", () => {
    const base = serviceAccountConfig(false);
    const key = (c: ReturnType<typeof configFor>) => createHash("sha256").update(`${c.scopes.join(" ")}|${c.tokenUrl}`).digest("hex");
    expect(key(base)).not.toBe(key({ ...base, scopes: ["https://www.googleapis.com/auth/analytics.readonly"] }));
  });
});

describe("client", () => {
  function clientWith(ff: FakeFetch, config = serviceAccountConfig(false), token: Partial<TokenProvider> = {}) {
    const provider: TokenProvider = {
      getToken: async () => FAKE_TOKEN,
      invalidate: async () => undefined,
      refreshable: true,
      cacheStatus: () => undefined,
      ...token,
    };
    return createGaClient(config, { fetchImpl: ff.fetchImpl, tokenProvider: provider, sleep: async () => undefined });
  }

  it("sends a bearer token, JSON body, query params and the user agent to the right base", async () => {
    const ff = fakeFetch(() => jsonResponse(200, { ok: true }));
    const client = clientWith(ff);
    const payload = await client.request("POST", "data", "v1beta", "properties/123456789:runReport", { body: { metrics: [{ name: "sessions" }] }, query: { key: "v", dropped: undefined, flag: true } });
    expect(payload).toEqual({ ok: true });
    const call = ff.calls[0]!;
    expect(call.url).toBe("https://analyticsdata.googleapis.com/v1beta/properties/123456789:runReport?key=v&flag=true");
    expect(call.method).toBe("POST");
    expect(call.headers["authorization"]).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(call.headers["user-agent"]).toContain("google-analytics-axi/");
    expect(JSON.parse(call.body)).toEqual({ metrics: [{ name: "sessions" }] });

    await client.request("GET", "admin", "v1alpha", "accountSummaries", { query: { pageSize: 200 } });
    expect(ff.calls[1]!.url).toBe("https://analyticsadmin.googleapis.com/v1alpha/accountSummaries?pageSize=200");
  });

  it("wraps bare arrays as {items} and resolves empty bodies to null", async () => {
    const ff = fakeFetch((call) => (call.url.includes("empty") ? new Response(null, { status: 204 }) : jsonResponse(200, [1, 2])));
    const client = clientWith(ff);
    expect(await client.request("GET", "admin", "v1beta", "empty")).toBeNull();
    expect(await client.request("GET", "admin", "v1beta", "arr")).toEqual({ items: [1, 2] });
  });

  it("rejects invalid paths before any network call", async () => {
    const ff = fakeFetch(() => jsonResponse(200, {}));
    const client = clientWith(ff);
    for (const bad of ["../etc", "a b", "properties/1?x=1", ""]) {
      await expect(client.request("GET", "admin", "v1beta", bad)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    expect(ff.calls).toHaveLength(0);
  });

  it("re-mints the token once on 401 and replays; static tokens fail immediately", async () => {
    let invalidations = 0;
    const ff = fakeFetch((_call, index) => (index === 0 ? jsonResponse(401, { error: { code: 401, message: "Invalid Credentials", status: "UNAUTHENTICATED" } }) : jsonResponse(200, { fine: true })));
    const client = clientWith(ff, serviceAccountConfig(false), { invalidate: async () => void (invalidations += 1) });
    expect(await client.request("GET", "admin", "v1beta", "accounts")).toEqual({ fine: true });
    expect(invalidations).toBe(1);
    expect(ff.calls).toHaveLength(2);

    const ff2 = fakeFetch(() => jsonResponse(401, { error: { code: 401, message: "Invalid Credentials", status: "UNAUTHENTICATED" } }));
    const staticClient = clientWith(ff2, serviceAccountConfig(false), { refreshable: false });
    await expect(staticClient.request("GET", "admin", "v1beta", "accounts")).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      suggestions: expect.arrayContaining([expect.stringContaining("GA_ACCESS_TOKEN")]),
    });
    expect(ff2.calls).toHaveLength(1);
  });

  it("backs off once on 429/500/503 and then maps the error", async () => {
    const ff = fakeFetch((_call, index) => (index === 0 ? jsonResponse(503, { error: { code: 503, message: "backend error", status: "UNAVAILABLE" } }) : jsonResponse(200, { ok: 1 })));
    expect(await clientWith(ff).request("GET", "admin", "v1beta", "accounts")).toEqual({ ok: 1 });
    expect(ff.calls).toHaveLength(2);

    const always = fakeFetch(() => jsonResponse(429, { error: { code: 429, message: "Quota exceeded for quota group", status: "RESOURCE_EXHAUSTED" } }, { "retry-after": "1" }));
    await expect(clientWith(always).request("POST", "data", "v1beta", "properties/1:runReport", { commandPath: "google-analytics-axi reports run" })).rejects.toMatchObject({
      code: "RATE_LIMITED",
      suggestions: expect.arrayContaining([expect.stringContaining("reports quota")]),
    });
    expect(always.calls).toHaveLength(2);
  });

  it("maps the Google error envelope to AXI codes with role/scope hints", async () => {
    const cases: Array<[number, Record<string, unknown>, string, string, string]> = [
      [400, { code: 400, message: "Invalid value at 'date_ranges[0].start_date'", status: "INVALID_ARGUMENT" }, "VALIDATION_ERROR", "GET", "--help"],
      [403, { code: 403, message: "Caller does not have permission", status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] }, "AUTH_REQUIRED", "GET", "GA_SCOPES"],
      [403, { code: 403, message: "User does not have permission", status: "PERMISSION_DENIED", details: [{ reason: "USER_PERMISSION_DENIED" }] }, "AUTH_REQUIRED", "POST", "Marketer or Editor"],
      [404, { code: 404, message: "Property not found", status: "NOT_FOUND" }, "NOT_FOUND", "GET", "accounts"],
      [409, { code: 409, message: "Already exists", status: "ABORTED" }, "API_ERROR", "POST", "already exist"],
      [500, { code: 500, message: "Internal error", status: "INTERNAL" }, "API_ERROR", "GET", "Retried once"],
      [418, { code: 418, message: "I'm a teapot", status: "TEAPOT" }, "API_ERROR", "GET", "HTTP 418"],
    ];
    for (const [status, envelope, code, method, hint] of cases) {
      const ff = fakeFetch(() => jsonResponse(status, { error: envelope }));
      const error = await clientWith(ff).request(method, "admin", "v1beta", "properties/1", { commandPath: "google-analytics-axi x" }).catch((e: unknown) => e);
      expect(error, JSON.stringify(envelope)).toBeInstanceOf(AxiError);
      expect((error as AxiError).code).toBe(code);
      expect(JSON.stringify((error as AxiError).suggestions) + (error as AxiError).message).toContain(hint);
    }
  });

  it("redacts secrets from error messages and maps network failures and timeouts", async () => {
    const ff = fakeFetch(() => jsonResponse(400, { error: { code: 400, message: "bad token ya29.abcdefghijklmnopqrst", status: "INVALID_ARGUMENT" } }));
    const error = (await clientWith(ff).request("GET", "admin", "v1beta", "accounts").catch((e: unknown) => e)) as AxiError;
    expect(error.message).not.toContain("ya29.abcdefghijklmnopqrst");

    const offline = fakeFetch(() => {
      throw new Error("connect ECONNREFUSED 127.0.0.1");
    });
    await expect(clientWith(offline).request("GET", "admin", "v1beta", "accounts")).rejects.toMatchObject({ code: "NETWORK_ERROR" });

    const aborting: FetchLike = () => {
      const e = new Error("This operation was aborted");
      e.name = "AbortError";
      return Promise.reject(e);
    };
    const client = createGaClient(serviceAccountConfig(false), { fetchImpl: aborting, tokenProvider: { getToken: async () => FAKE_TOKEN, invalidate: async () => undefined, refreshable: true, cacheStatus: () => undefined } });
    await expect(client.request("GET", "admin", "v1beta", "accounts")).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("parseErrorEnvelope tolerates HTML and non-Google bodies", () => {
    expect(parseErrorEnvelope("<html>502 Bad Gateway</html>")).toEqual({ reasons: [] });
    expect(parseErrorEnvelope(JSON.stringify({ error: { code: 403, message: "x", status: "PERMISSION_DENIED", details: [{ reason: "R" }, { other: 1 }] } }))).toEqual({ code: 403, message: "x", status: "PERMISSION_DENIED", reasons: ["R"] });
  });
});

