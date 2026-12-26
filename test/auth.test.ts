import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AxiError } from "axi-sdk-js";
import { authCommand } from "../src/commands/auth";
import { buildAuthorizeUrl, credentialsPath, pkcePair, readLoginCredentials, revokeLogin, runLogin, saveLoginCredentials } from "../src/api/oauth-login";
import { LOGIN_CREDENTIALS_FILE, resolveConfig } from "../src/lib/env";
import { codeOf, contextFor } from "./helpers";

/**
 * The auth family and the loopback OAuth login. The login test starts the
 * real local callback server and drives it with fetch; Google's endpoints are
 * fakes. Client secrets below are obvious placeholders.
 */

const CLIENT_ID = "1234567890-example.apps.googleusercontent.com";
const CLIENT_SECRET = "example-client-secret-placeholder";
const SCOPES = ["https://www.googleapis.com/auth/analytics.readonly", "https://www.googleapis.com/auth/analytics.edit"];

describe("auth status / login / logout commands", () => {
  it("status reports the method, source, scopes and cache state without secrets", async () => {
    const { ctx } = contextFor([{}]);
    const result = (await authCommand(["status"], ctx)) as Record<string, unknown>;
    expect(result["method"]).toBe("service-account");
    expect(result["account"]).toBe("sa@example.invalid");
    expect(result["scopes"]).toEqual(["analytics.readonly", "analytics.edit"]);
    expect(result["read_only"]).toBe(false);
    expect(result["default_property"]).toBe("123456789");
    expect(result["token_cache"]).toBe("disabled (GA_CACHE_DIR=off)");
    expect(JSON.stringify(result)).not.toContain("not-a-real-key");

    const none = contextFor([{}], { authMethod: "none", credentials: undefined, accountLabel: undefined, credentialSource: undefined, defaultProperty: undefined });
    const empty = (await authCommand(["status"], none.ctx)) as Record<string, unknown>;
    expect(empty["method"]).toBe("none");
    expect(empty["token_cache"]).toBe("not applicable (no credential)");
    expect(JSON.stringify(empty["help"])).toContain("GOOGLE_APPLICATION_CREDENTIALS");

    const json = (await authCommand(["status", "--json"], ctx)) as string;
    expect(JSON.parse(json)["method"]).toBe("service-account");
    const ro = (await authCommand(["status"], contextFor([{}], { readOnly: true }).ctx)) as Record<string, unknown>;
    expect(ro["read_only"]).toBe(true);
    expect(JSON.stringify(ro["help"])).toContain("GA_READ_ONLY");
  });

  it("login without an OAuth client fails locally; unknown subcommands fail loud", async () => {
    const { ctx, calls } = contextFor([{}]);
    let caught: unknown;
    try {
      await authCommand(["login"], ctx);
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe("VALIDATION_ERROR");
    expect((caught as AxiError).message).toContain("OAuth client");
    expect(JSON.stringify((caught as AxiError).suggestions)).toContain("Desktop app");
    expect(calls).toHaveLength(0);
    try {
      await authCommand(["whoami"], ctx);
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe("VALIDATION_ERROR");
    const help = (await authCommand([], ctx)) as { help_text: string };
    expect(help.help_text).toContain("auth login");
  });
});

describe("loopback OAuth login", () => {
  it("runs PKCE end to end: consent URL, loopback callback, code exchange, 0600 storage, revoke on logout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ga-login-"));
    let exchanged: URLSearchParams | undefined;
    let authorizeUrl: URL | undefined;

    const login = await runLogin(
      { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, scopes: SCOPES, tokenUrl: "https://token.example.test/token" },
      {
        write: () => undefined,
        fetchImpl: async (url, init) => {
          if (String(url) === "https://token.example.test/token") {
            exchanged = new URLSearchParams(String(init.body));
            return new Response(JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 3600, scope: SCOPES.join(" ") }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          throw new Error(`unexpected fetch ${url}`);
        },
        openUrl: async (url) => {
          authorizeUrl = new URL(url);
          const state = authorizeUrl.searchParams.get("state")!;
          const redirectUri = authorizeUrl.searchParams.get("redirect_uri")!;
          await fetch(`${redirectUri}/?code=4/0AbCdEfGhIjKlMnOpQrStUvWxYz&state=${state}`);
        },
      },
    );

    expect(authorizeUrl!.origin).toBe("https://accounts.google.com");
    expect(authorizeUrl!.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorizeUrl!.searchParams.get("access_type")).toBe("offline");
    expect(exchanged?.get("grant_type")).toBe("authorization_code");
    expect(exchanged?.get("client_id")).toBe(CLIENT_ID);
    expect(exchanged?.get("client_secret")).toBe(CLIENT_SECRET);
    expect(exchanged?.get("code")).toBe("4/0AbCdEfGhIjKlMnOpQrStUvWxYz");
    expect(exchanged?.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(exchanged?.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(login.credentials).toMatchObject({ type: "authorized-user", clientId: CLIENT_ID, refreshToken: "rt" });
    expect(login.grantedScopes).toEqual(SCOPES);

    const path = saveLoginCredentials(dir, login.credentials);
    expect(path).toBe(join(dir, LOGIN_CREDENTIALS_FILE));
    expect(credentialsPath(dir)).toBe(path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readLoginCredentials(dir)).toEqual(login.credentials);
    expect(readFileSync(path, "utf8")).toContain("\"type\": \"authorized_user\"");
    expect(readFileSync(path, "utf8")).toContain("\"refresh_token\": \"rt\"");
    expect(readFileSync(path, "utf8")).not.toContain("access_token");

    const resolved = resolveConfig({ HOME: "/nonexistent", GA_CONFIG_DIR: dir });
    expect(resolved.authMethod).toBe("oauth-login");
    expect(resolved.credentials).toMatchObject({ clientId: CLIENT_ID, refreshToken: "rt" });
    expect(resolved.secrets).toContain("rt");

    const revoked = await revokeLogin(dir, {
      fetchImpl: async (url) => {
        expect(String(url)).toBe("https://oauth2.googleapis.com/revoke?token=rt");
        return new Response("", { status: 200 });
      },
    });
    expect(revoked).toEqual({ revoked: true, removed: true });
    expect(existsSync(path)).toBe(false);
    expect(readLoginCredentials(dir)).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it("rejects a missing refresh token, a declined consent, and a state mismatch", async () => {
    const base = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, scopes: SCOPES, tokenUrl: "https://token.example.test/token" };
    const tokenResponse = (body: Record<string, unknown>) => async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

    let caught: unknown;
    try {
      await runLogin(base, {
        write: () => undefined,
        fetchImpl: tokenResponse({ access_token: "at", expires_in: 3600 }),
        openUrl: async (url) => {
          const state = new URL(url).searchParams.get("state")!;
          await fetch(`${new URL(url).searchParams.get("redirect_uri")}/?code=x&state=${state}`);
        },
      });
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe("AUTH_REQUIRED");
    expect((caught as AxiError).message).toContain("no refresh token");

    caught = undefined;
    try {
      await runLogin(base, {
        write: () => undefined,
        fetchImpl: tokenResponse({}),
        openUrl: async (url) => {
          await fetch(`${new URL(url).searchParams.get("redirect_uri")}/?error=access_denied&state=${new URL(url).searchParams.get("state")}`);
        },
      });
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe("AUTH_REQUIRED");
    expect((caught as AxiError).message).toContain("access_denied");

    caught = undefined;
    try {
      await runLogin(base, {
        write: () => undefined,
        fetchImpl: tokenResponse({ access_token: "at", refresh_token: "rt" }),
        openUrl: async (url) => {
          await fetch(`${new URL(url).searchParams.get("redirect_uri")}/?code=x&state=wrong`);
        },
      });
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe("AUTH_REQUIRED");
    expect((caught as AxiError).message).toContain("state mismatch");

    caught = undefined;
    try {
      await runLogin(base, {
        write: () => undefined,
        fetchImpl: async () => new Response(JSON.stringify({ error: "redirect_uri_mismatch", error_description: "Bad redirect" }), { status: 400 }),
        openUrl: async (url) => {
          await fetch(`${new URL(url).searchParams.get("redirect_uri")}/?code=x&state=${new URL(url).searchParams.get("state")}`);
        },
      });
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe("AUTH_REQUIRED");
    expect(JSON.stringify((caught as AxiError).suggestions)).toContain("Desktop app");
  });

  it("pkce pair and authorize URL follow RFC 8252 / Google's parameters", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(challenge).toHaveLength(43);
    const url = new URL(buildAuthorizeUrl({ clientId: CLIENT_ID, redirectUri: "http://127.0.0.1:1234", scopes: SCOPES, state: "st", codeChallenge: challenge }));
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("scope")).toBe(SCOPES.join(" "));
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
  });
});

