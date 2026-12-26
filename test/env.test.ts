import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ENV_KEYS,
  collapseHome,
  defaultScopes,
  loadCredentialsJson,
  parseScopes,
  redact,
  resolveConfig,
  validateHttpsUrl,
  wellKnownAdcPath,
  LOGIN_CREDENTIALS_FILE,
} from "../src/lib/env.js";

const ISOLATED: NodeJS.ProcessEnv = { HOME: "/nonexistent-home" };

describe("env: scopes and urls", () => {
  it("defaults to readonly + edit, readonly only under GA_READ_ONLY", () => {
    expect(defaultScopes(false)).toEqual(["https://www.googleapis.com/auth/analytics.readonly", "https://www.googleapis.com/auth/analytics.edit"]);
    expect(defaultScopes(true)).toEqual(["https://www.googleapis.com/auth/analytics.readonly"]);
  });

  it("parses GA_SCOPES with spaces or commas and rejects non-Google scopes", () => {
    expect(parseScopes("https://www.googleapis.com/auth/analytics.readonly, https://www.googleapis.com/auth/analytics.manage.users")).toHaveLength(2);
    expect(() => parseScopes("openid")).toThrow(/must start with/);
    expect(() => parseScopes("   ")).toThrow(/empty/);
  });

  it("validates HTTPS-only urls without credentials, query or fragment", () => {
    expect(validateHttpsUrl("https://analyticsadmin.googleapis.com/", "GA_ADMIN_API_URL", "x")).toBe("https://analyticsadmin.googleapis.com");
    for (const bad of ["http://example.com", "https://user:pw@example.com", "https://example.com/?a=1", "https://example.com/#frag", "not a url"]) {
      expect(() => validateHttpsUrl(bad, "GA_ADMIN_API_URL", "x")).toThrow();
    }
  });

  it("collapses only the home prefix for display", () => {
    expect(collapseHome("/home/me/.config/x.json", "/home/me")).toBe("~/.config/x.json");
    expect(collapseHome("/elsewhere/x.json", "/home/me")).toBe("/elsewhere/x.json");
  });
});

describe("env: resolveConfig precedence", () => {
  it("is unauthenticated with nothing set, defaulting to both scopes", () => {
    const config = resolveConfig(ISOLATED);
    expect(config.authMethod).toBe("none");
    expect(config.scopes).toHaveLength(2);
    expect(config.readOnly).toBe(false);
    expect(config.cacheDir).toContain("google-analytics-axi");
  });

  it("prefers GA_ACCESS_TOKEN and refuses it together with a credentials file", () => {
    const config = resolveConfig({ ...ISOLATED, GA_ACCESS_TOKEN: "tok" });
    expect(config.authMethod).toBe("access-token");
    expect(config.secrets).toContain("tok");
    expect(() => resolveConfig({ ...ISOLATED, GA_ACCESS_TOKEN: "tok", GOOGLE_APPLICATION_CREDENTIALS: "/x.json" })).toThrow(/not both/);
  });

  it("loads a service account key from GOOGLE_APPLICATION_CREDENTIALS and registers its fields as redaction secrets", () => {
    const dir = mkdtempSync(join(tmpdir(), "ga-env-"));
    const path = join(dir, "key.json");
    writeFileSync(path, JSON.stringify({ type: "service_account", client_email: "sa@example.invalid", private_key: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----", project_id: "proj" }));
    const config = resolveConfig({ ...ISOLATED, GOOGLE_APPLICATION_CREDENTIALS: path });
    expect(config.authMethod).toBe("service-account");
    expect(config.accountLabel).toBe("sa@example.invalid");
    expect(config.credentials).toMatchObject({ clientEmail: "sa@example.invalid" });
    expect(config.secrets).toContain("proj");
    expect(config.credentialSource).toContain(ENV_KEYS.credentials);
    rmSync(dir, { recursive: true, force: true });
  });

  it("rejects relative, missing, or malformed credential files with VALIDATION_ERROR", () => {
    expect(() => resolveConfig({ ...ISOLATED, GOOGLE_APPLICATION_CREDENTIALS: "relative.json" })).toThrow(/absolute/);
    expect(() => resolveConfig({ ...ISOLATED, GOOGLE_APPLICATION_CREDENTIALS: "/definitely/missing.json" })).toThrow(/not found/);
    expect(() => loadCredentialsJson("{not json", "x")).toThrow(/not valid JSON/);
    expect(() => loadCredentialsJson("[]", "x")).toThrow(/JSON object/);
    expect(() => loadCredentialsJson(JSON.stringify({ type: "external_account" }), "x")).toThrow(/external_account/);
    expect(() => loadCredentialsJson(JSON.stringify({ type: "service_account", client_email: "a" }), "x")).toThrow(/private_key/);
    expect(() => loadCredentialsJson(JSON.stringify({ type: "authorized_user", client_id: "a" }), "x")).toThrow(/refresh_token/);
  });

  it("falls back to the gcloud well-known ADC file, honoring CLOUDSDK_CONFIG", () => {
    const dir = mkdtempSync(join(tmpdir(), "ga-adc-"));
    writeFileSync(join(dir, "application_default_credentials.json"), JSON.stringify({ type: "authorized_user", client_id: "cid", client_secret: "sec", refresh_token: "rt" }));
    expect(wellKnownAdcPath({ ...ISOLATED, CLOUDSDK_CONFIG: dir }, "/nonexistent-home")).toBe(join(dir, "application_default_credentials.json"));
    const config = resolveConfig({ ...ISOLATED, CLOUDSDK_CONFIG: dir });
    expect(config.authMethod).toBe("authorized-user");
    expect(config.credentials).toMatchObject({ clientId: "cid", refreshToken: "rt" });
    rmSync(dir, { recursive: true, force: true });
  });

  it("uses the auth login token under GA_CONFIG_DIR when nothing else is set", () => {
    const dir = mkdtempSync(join(tmpdir(), "ga-login-"));
    writeFileSync(join(dir, LOGIN_CREDENTIALS_FILE), JSON.stringify({ type: "authorized_user", client_id: "cid", client_secret: "sec", refresh_token: "rt", scopes: [] }));
    const config = resolveConfig({ ...ISOLATED, GA_CONFIG_DIR: dir });
    expect(config.authMethod).toBe("oauth-login");
    expect(config.credentialSource).toContain("auth login");
    rmSync(dir, { recursive: true, force: true });
  });

  it("opts into the metadata server with GA_USE_METADATA or GCE_METADATA_HOST", () => {
    expect(resolveConfig({ ...ISOLATED, GA_USE_METADATA: "true" }).authMethod).toBe("metadata");
    const config = resolveConfig({ ...ISOLATED, GCE_METADATA_HOST: "169.254.169.254" });
    expect(config.authMethod).toBe("metadata");
    expect(config.metadataHost).toBe("169.254.169.254");
    expect(resolveConfig({ ...ISOLATED, GA_USE_METADATA: "false" }).authMethod).toBe("none");
  });

  it("validates GA_TIMEOUT_MS and GA_READ_ONLY shapes", () => {
    expect(() => resolveConfig({ ...ISOLATED, GA_TIMEOUT_MS: "500" })).toThrow(/between/);
    expect(() => resolveConfig({ ...ISOLATED, GA_TIMEOUT_MS: "abc" })).toThrow(/integer/);
    expect(resolveConfig({ ...ISOLATED, GA_READ_ONLY: "yes", GA_PROPERTY: "123456789" })).toMatchObject({ readOnly: true, defaultProperty: "123456789" });
  });
});

describe("env: redact", () => {
  it("scrubs tokens, JWTs, PEM blocks, API keys and explicit secrets", () => {
    const text = "Bearer ya29.abc123 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop AIzaSyA1234567890abcdefghijklmnopqrstuv 4/0AbCDeFgHiJkLmNoPqRsTuVwXyZ0123456789abcdefg";
    const out = redact(text, ["s3cr3t-value"]);
    expect(out).not.toContain("ya29.abc123");
    expect(out).not.toContain("eyJhbGci");
    expect(out).not.toContain("AIza");
    expect(out).not.toContain("4/0AbCDe");
    expect(out).toContain("ya29.***");
    expect(redact("key s3cr3t-value here", ["s3cr3t-value"])).toBe("key *** here");
    expect(redact('{"access_token":"abcdef"}')).toBe('{"access_token":"***"}');
    expect(redact("-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----")).toBe("***");
  });
});

