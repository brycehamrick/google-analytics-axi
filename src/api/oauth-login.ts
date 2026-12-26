import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { AxiError } from "axi-sdk-js";
import { collapseHome, LOGIN_CREDENTIALS_FILE, redact, type AuthorizedUserKey } from "../lib/env.js";
import { formBody, USER_AGENT } from "./google-auth.js";

/**
 * Google OAuth 2.0 for installed apps (RFC 8252): authorization-code + PKCE
 * over a loopback redirect. The MCP server's multi-tenant `--oauth` mode
 * proxies this same Google consent flow server-side; here each developer
 * consents once and the refresh token is kept locally (0600).
 */

export const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";

/** In-memory shape (camelCase like the rest of this codebase). */
export interface LoginCredentials {
  type: "authorized-user";
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  scopes: string[];
  obtainedAt: string;
}

/**
 * On-disk shape: exactly what `gcloud auth application-default login` writes
 * (type: authorized_user, snake_case), so the file also works as
 * GOOGLE_APPLICATION_CREDENTIALS and survives our own ADC loader.
 */
interface LoginCredentialsDisk {
  type: "authorized_user";
  client_id: string;
  client_secret: string;
  refresh_token: string;
  scopes?: string[];
  obtained_at?: string;
}

function toDisk(credentials: LoginCredentials): LoginCredentialsDisk {
  return {
    type: "authorized_user",
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
    refresh_token: credentials.refreshToken,
    scopes: credentials.scopes,
    obtained_at: credentials.obtainedAt,
  };
}

function fromDisk(parsed: Record<string, unknown>): LoginCredentials | undefined {
  const type = parsed["type"];
  if (type !== "authorized_user" && type !== "authorized-user") return undefined;
  const clientId = typeof parsed["client_id"] === "string" ? parsed["client_id"] : undefined;
  const clientSecret = typeof parsed["client_secret"] === "string" ? parsed["client_secret"] : undefined;
  const refreshToken = typeof parsed["refresh_token"] === "string" ? parsed["refresh_token"] : undefined;
  if (!clientId || !clientSecret || !refreshToken) return undefined;
  const scopes = Array.isArray(parsed["scopes"]) ? parsed["scopes"].filter((item): item is string => typeof item === "string") : [];
  return {
    type: "authorized-user",
    clientId,
    clientSecret,
    refreshToken,
    scopes,
    obtainedAt: typeof parsed["obtained_at"] === "string" ? parsed["obtained_at"] : "",
  };
}

export interface LoginOptions {
  clientId: string;
  clientSecret: string;
  scopes: string[];
  tokenUrl: string;
  /** Loopback port; 0 (default) picks a free one. */
  port?: number;
  /** Print the consent URL instead of opening a browser. */
  noBrowser?: boolean;
  timeoutMs?: number;
}

export interface LoginDeps {
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  openUrl?: (url: string) => Promise<void>;
  write?: (chunk: string) => unknown;
}

export interface LoginResult {
  credentials: LoginCredentials;
  /** Space-separated scopes Google actually granted. */
  grantedScopes: string[];
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(64));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function buildAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  codeChallenge: string;
  loginHint?: string;
}): string {
  const url = new URL(GOOGLE_AUTHORIZE_URL);
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", params.scopes.join(" "));
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (params.loginHint) url.searchParams.set("login_hint", params.loginHint);
  return url.toString();
}

/** Default browser opener: detached `open` / `xdg-open` / `cmd /c start`. */
export function openBrowser(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", reject);
    child.on("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

interface CallbackResult {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}

/**
 * Install the loopback handler and resolve once Google redirects back with
 * ?code= / ?error=. Must be called BEFORE the browser is opened, or a fast
 * callback would arrive with no listener and hang.
 */
export function waitForCallback(server: Server, timeoutMs: number): Promise<CallbackResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (run: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close();
      run();
    };
    const timer = setTimeout(() => {
      finish(() =>
        reject(
          new AxiError(`login timed out after ${Math.round(timeoutMs / 1000)}s waiting for the browser`, "AUTH_REQUIRED", [
            "Re-run `google-analytics-axi auth login` and complete the sign-in",
          ]),
        ),
      );
    }, timeoutMs);

    server.on("request", (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const result: CallbackResult = {
        code: url.searchParams.get("code") ?? undefined,
        state: url.searchParams.get("state") ?? undefined,
        error: url.searchParams.get("error") ?? undefined,
        errorDescription: url.searchParams.get("error_description") ?? undefined,
      };
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        result.code
          ? "<html><body style=\"font-family:sans-serif;padding:2rem\"><h2>Signed in</h2><p>You can close this window and return to the terminal.</p></body></html>"
          : "<html><body style=\"font-family:sans-serif;padding:2rem\"><h2>Sign-in failed</h2><p>Return to the terminal for details.</p></body></html>",
      );
      finish(() => resolve(result));
    });
    server.on("error", (error) => finish(() => reject(error)));
  });
}

export async function exchangeCode(params: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  codeVerifier: string;
  tokenUrl: string;
  secrets: string[];
}, fetchImpl: (url: string, init: RequestInit) => Promise<Response>): Promise<{ accessToken: string; refreshToken?: string; expiresIn: number; scope?: string }> {
  let response: Response;
  try {
    response = await fetchImpl(params.tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
        "user-agent": USER_AGENT,
      },
      body: formBody({
        code: params.code,
        client_id: params.clientId,
        client_secret: params.clientSecret,
        redirect_uri: params.redirectUri,
        grant_type: "authorization_code",
        code_verifier: params.codeVerifier,
      }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AxiError(`network error during the token exchange: ${redact(message, params.secrets)}`, "NETWORK_ERROR", [
      "Check your connection and GA_OAUTH_TOKEN_URL",
    ]);
  }
  const bodyText = await response.text().catch(() => "");
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    // handled below
  }
  if (!response.ok) {
    const detail = redact(
      [body["error"], body["error_description"]].filter((item) => typeof item === "string").join(": ") || bodyText.slice(0, 200),
      params.secrets,
    );
    const hint =
      body["error"] === "redirect_uri_mismatch"
        ? "Add the loopback redirect (http://127.0.0.1) to the OAuth client as a Desktop app type, or create a Desktop app client"
        : "Check GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET against the Cloud console (APIs & Services > Credentials)";
    throw new AxiError(`Google rejected the login (HTTP ${response.status}): ${detail}`, "AUTH_REQUIRED", [hint]);
  }
  const accessToken = typeof body["access_token"] === "string" ? body["access_token"] : undefined;
  if (!accessToken) {
    throw new AxiError("token endpoint returned no access_token during login", "AUTH_REQUIRED");
  }
  return {
    accessToken,
    refreshToken: typeof body["refresh_token"] === "string" ? body["refresh_token"] : undefined,
    expiresIn: typeof body["expires_in"] === "number" ? body["expires_in"] : 3600,
    scope: typeof body["scope"] === "string" ? body["scope"] : undefined,
  };
}

export async function runLogin(options: LoginOptions, deps: LoginDeps = {}): Promise<LoginResult> {
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const openUrl = deps.openUrl ?? openBrowser;
  const write = deps.write ?? ((chunk: string) => process.stderr.write(chunk));
  const secrets = [options.clientSecret];
  const timeoutMs = options.timeoutMs ?? 300_000;

  const { verifier, challenge } = pkcePair();
  const state = base64url(randomBytes(24));
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const redirectUri = `http://127.0.0.1:${port}`;
  const authorizeUrl = buildAuthorizeUrl({
    clientId: options.clientId,
    redirectUri,
    scopes: options.scopes,
    state,
    codeChallenge: challenge,
  });

  const callbackPromise = waitForCallback(server, timeoutMs);
  callbackPromise.catch(() => undefined); // observed below; keep the timer from becoming an unhandled rejection

  if (options.noBrowser) {
    write(`Open this URL to sign in:\n${authorizeUrl}\n`);
  } else {
    try {
      await openUrl(authorizeUrl);
      write("Opening the browser for Google sign-in (pass --no-browser to print the URL instead).\n");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      write(`Could not open a browser (${message}). Open this URL instead:\n${authorizeUrl}\n`);
    }
  }

  const callback = await callbackPromise;
  if (callback.error || !callback.code) {
    throw new AxiError(
      `login failed: ${callback.error ?? "no authorization code returned"}${callback.errorDescription ? ` (${redact(callback.errorDescription, secrets)})` : ""}`,
      "AUTH_REQUIRED",
      [callback.error === "access_denied" ? "The consent screen was declined; re-run `google-analytics-axi auth login`" : "Re-run `google-analytics-axi auth login`"],
    );
  }
  if (callback.state !== state) {
    throw new AxiError("login failed: OAuth state mismatch (possible CSRF); try again", "AUTH_REQUIRED");
  }

  const token = await exchangeCode(
    {
      code: callback.code,
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      redirectUri,
      codeVerifier: verifier,
      tokenUrl: options.tokenUrl,
      secrets,
    },
    fetchImpl,
  );
  if (!token.refreshToken) {
    throw new AxiError("Google returned no refresh token; the login cannot be persisted", "AUTH_REQUIRED", [
      "Re-run `google-analytics-axi auth login` and make sure to grant consent (prompt=consent is sent automatically)",
    ]);
  }
  const grantedScopes = token.scope ? token.scope.split(/\s+/) : options.scopes;
  return {
    credentials: {
      type: "authorized-user",
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      refreshToken: token.refreshToken,
      scopes: grantedScopes,
      obtainedAt: new Date().toISOString(),
    },
    grantedScopes,
  };
}

export function credentialsPath(configDir: string): string {
  return join(configDir, LOGIN_CREDENTIALS_FILE);
}

/** Write the login refresh token atomically with 0600 permissions. */
export function saveLoginCredentials(configDir: string, credentials: LoginCredentials): string {
  const path = credentialsPath(configDir);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(toDisk(credentials), null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AxiError(`could not write login credentials to ${collapseHome(path)}: ${message}`, "AUTH_REQUIRED", [
      "Check GA_CONFIG_DIR points to a writable location",
    ]);
  }
  return path;
}

export function readLoginCredentials(configDir: string): LoginCredentials | undefined {
  const path = credentialsPath(configDir);
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return fromDisk(parsed as Record<string, unknown>);
  } catch {
    // absent or unreadable: treated as not logged in
  }
  return undefined;
}

/** Revoke the refresh token at Google (best effort) and delete the local file. */
export async function revokeLogin(
  configDir: string,
  deps: { fetchImpl?: (url: string, init: RequestInit) => Promise<Response> } = {},
): Promise<{ revoked: boolean; removed: boolean }> {
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const path = credentialsPath(configDir);
  const stored = readLoginCredentials(configDir);
  let revoked = false;
  if (stored) {
    try {
      const response = await fetchImpl(`${GOOGLE_REVOKE_URL}?${new URLSearchParams({ token: stored.refreshToken }).toString()}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": USER_AGENT },
        body: "",
      });
      revoked = response.ok;
    } catch {
      // Offline: the local file still goes away.
    }
  }
  let removed = false;
  try {
    rmSync(path, { force: true });
    removed = true;
  } catch {
    removed = false;
  }
  return { revoked, removed };
}

export function toAuthorizedUserKey(credentials: LoginCredentials): AuthorizedUserKey {
  return {
    type: "authorized-user",
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    refreshToken: credentials.refreshToken,
  };
}
