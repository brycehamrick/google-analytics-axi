import { AxiError } from "axi-sdk-js";
import { type GaConfig, redact } from "../lib/env.js";
import { createTokenProvider, USER_AGENT, type FetchLike, type TokenProvider } from "./google-auth.js";

/**
 * Minimal REST client for the Google Analytics Admin and Data APIs.
 *
 * Every call goes through `request()`: it acquires a token (disk-cached),
 * sends exactly one fetch, and maps Google's `{error:{code,message,status}}`
 * envelope to AxiError codes. Two bounded retries keep agents productive:
 * one after a token refresh on 401 (when the credential can be re-minted),
 * one after backoff on 429/500/503. Nothing here prompts.
 */

export type ApiSurface = "admin" | "data";
export type ApiVersion = "v1beta" | "v1alpha";

export const SURFACES: Record<ApiSurface, { label: string; defaultVersion: ApiVersion }> = {
  admin: { label: "Google Analytics Admin API", defaultVersion: "v1beta" },
  data: { label: "Google Analytics Data API", defaultVersion: "v1beta" },
};

export interface RequestOptions {
  /** Query params; undefined, empty-string and false values are dropped. */
  query?: Record<string, string | number | boolean | undefined>;
  /** JSON request body. */
  body?: unknown;
  timeoutMs?: number;
  /** CLI path used in error suggestions, e.g. "google-analytics-axi key-events list". */
  commandPath?: string;
}

export interface GaClient {
  /**
   * Perform one REST call and return the parsed JSON body. 204 responses and
   * empty bodies resolve to null. Structured errors throw AxiError.
   */
  request(
    method: string,
    surface: ApiSurface,
    version: ApiVersion,
    path: string,
    opts?: RequestOptions,
  ): Promise<Record<string, unknown> | null>;
  config: GaConfig;
  auth: TokenProvider;
}

export interface GaClientDeps {
  fetchImpl?: FetchLike;
  tokenProvider?: TokenProvider;
  sleep?: (ms: number) => Promise<void>;
}

const MAX_BACKOFF_MS = 5_000;
const PATH_PATTERN = /^[a-zA-Z0-9/_{}.%:@-]*$/;

export function surfaceBaseUrl(config: GaConfig, surface: ApiSurface): string {
  return surface === "admin" ? config.apiUrlAdmin : config.apiUrlData;
}

/** Validate a path relative to the versioned base (used by `api`). */
export function validateApiPath(path: string): string {
  const cleanPath = path.replace(/^\/+/, "");
  if (cleanPath.length === 0 || !PATH_PATTERN.test(cleanPath) || cleanPath.includes("..")) {
    throw new AxiError(
      `path must be relative to the versioned base (letters, digits, /, -, _, ., :, {, }, @), got: ${path}`,
      "VALIDATION_ERROR",
      ["Example: admin/v1beta/accountSummaries or data/v1beta/properties/<id>:runReport"],
    );
  }
  return cleanPath;
}

export function createGaClient(config: GaConfig, deps: GaClientDeps = {}): GaClient {
  const fetchImpl: FetchLike = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const auth = deps.tokenProvider ?? createTokenProvider(config, deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {});
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const redactor = (text: string) => redact(text, config.secrets);

  async function sendOnce(
    method: string,
    surface: ApiSurface,
    version: ApiVersion,
    path: string,
    opts: RequestOptions,
    token: string,
  ): Promise<Response> {
    const base = surfaceBaseUrl(config, surface);
    const url = new URL(`${base}/${version}/${path}`);
    for (const [key, value] of Object.entries(opts.query ?? {})) {
      if (value === undefined || value === "" || value === false) continue;
      url.searchParams.set(key, String(value));
    }
    const timeoutMs = opts.timeoutMs ?? config.timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(url.toString(), {
        method,
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${token}`,
          "user-agent": USER_AGENT,
        },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new AxiError(`Google Analytics API request timed out after ${timeoutMs}ms (${method} /${version}/${path})`, "TIMEOUT", [
          "Retry, or raise GA_TIMEOUT_MS for heavy reports",
        ]);
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new AxiError(
        `network error reaching ${SURFACES[surface].label} at ${base}: ${redactor(message)}`,
        "NETWORK_ERROR",
        ["Check your connection and GA_ADMIN_API_URL / GA_DATA_API_URL"],
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async function request(
    method: string,
    surface: ApiSurface,
    version: ApiVersion,
    rawPath: string,
    opts: RequestOptions = {},
  ): Promise<Record<string, unknown> | null> {
    const path = validateApiPath(rawPath);
    const where = `${method} /${version}/${path}`;

    let refreshed = false;
    let backedOff = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const token = await auth.getToken();
      const response = await sendOnce(method, surface, version, path, opts, token);
      const bodyText = await response.text().catch(() => "");
      if (response.ok) return parsePayload(bodyText, where);

      const envelope = parseErrorEnvelope(bodyText);
      const status = response.status;

      // 401 with an expired/revoked token: re-mint once and replay.
      if (status === 401 && !refreshed && auth.refreshable) {
        refreshed = true;
        await auth.invalidate();
        continue;
      }
      // Throttling and transient server errors: back off once and replay.
      if ((status === 429 || status === 500 || status === 503) && !backedOff) {
        backedOff = true;
        const hint = Number(response.headers.get("retry-after"));
        const waitMs = Math.min(Number.isFinite(hint) && hint > 0 ? hint * 1000 : status === 429 ? 2_000 : 1_000, MAX_BACKOFF_MS);
        await sleep(waitMs);
        continue;
      }
      throw httpError(status, envelope, bodyText, method, surface, version, path, opts, auth.refreshable, redactor);
    }
    throw new AxiError(`Google Analytics API request failed after retries (${where})`, "API_ERROR");
  }

  return { request, config, auth };
}

function parsePayload(bodyText: string, where: string): Record<string, unknown> | null {
  if (bodyText.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (Array.isArray(parsed)) return { items: parsed };
    if (parsed === null || typeof parsed !== "object") {
      throw new Error("not an object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new AxiError(`Google Analytics API returned an unparseable response (${where}): ${bodyText.slice(0, 200)}`, "API_ERROR");
  }
}

export interface GoogleErrorEnvelope {
  code?: number;
  message?: string;
  status?: string;
  reasons: string[];
}

export function parseErrorEnvelope(bodyText: string): GoogleErrorEnvelope {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const error = (parsed as { error?: unknown }).error;
      if (error && typeof error === "object" && !Array.isArray(error)) {
        const record = error as { code?: unknown; message?: unknown; status?: unknown; details?: unknown };
        const reasons = Array.isArray(record.details)
          ? record.details
              .map((detail) => (detail && typeof detail === "object" && typeof (detail as { reason?: unknown }).reason === "string" ? (detail as { reason: string }).reason : undefined))
              .filter((reason): reason is string => reason !== undefined)
          : [];
        return {
          code: typeof record.code === "number" ? record.code : undefined,
          message: typeof record.message === "string" ? record.message : undefined,
          status: typeof record.status === "string" ? record.status : undefined,
          reasons,
        };
      }
    }
  } catch {
    // HTML error pages land here.
  }
  return { reasons: [] };
}

const WRITE_PERMISSION_HINT =
  "Write operations need the analytics.edit scope (GA_SCOPES or `gcloud auth application-default login --scopes=https://www.googleapis.com/auth/analytics.readonly,https://www.googleapis.com/auth/analytics.edit`) and at least the Marketer or Editor role on the property";

function httpError(
  status: number,
  envelope: GoogleErrorEnvelope,
  bodyText: string,
  method: string,
  surface: ApiSurface,
  version: ApiVersion,
  path: string,
  opts: RequestOptions,
  refreshable: boolean,
  redactor: (text: string) => string,
): AxiError {
  const message = redactor(envelope.message ?? bodyText.slice(0, 200));
  const where = `${method} /${version}/${path}`;
  const commandPath = opts.commandPath ?? "google-analytics-axi";
  const reasons = envelope.reasons.join(", ");
  const suffix = reasons ? ` [${reasons}]` : "";

  if (status === 400) {
    return new AxiError(`Google rejected ${where}: ${message}${suffix}`, "VALIDATION_ERROR", [
      `Check the flags against \`${commandPath} --help\``,
      surface === "data" ? "Dimension and metric API names: `google-analytics-axi metadata <property>`" : "Resource ids: `google-analytics-axi accounts`",
    ]);
  }
  if (status === 401) {
    if (!refreshable) {
      return new AxiError(`Google rejected the access token (HTTP 401) for ${where}`, "AUTH_REQUIRED", [
        "GA_ACCESS_TOKEN tokens expire after an hour; mint a fresh one and re-export it",
      ]);
    }
    return new AxiError(`Google rejected authentication (HTTP 401) for ${where}: ${message}`, "AUTH_REQUIRED", [
      "Run `google-analytics-axi auth status` to see which credential is in use",
    ]);
  }
  if (status === 403) {
    if (reasons.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT")) {
      const manageUsers = path.includes("accessBindings");
      return new AxiError(`Google denied ${where}: the token lacks a required scope`, "AUTH_REQUIRED", [
        manageUsers
          ? "accessBindings need the analytics.manage.users scope: export GA_SCOPES=\"https://www.googleapis.com/auth/analytics.readonly https://www.googleapis.com/auth/analytics.manage.users\" and re-authenticate"
          : `Widen GA_SCOPES (currently requested: see \`auth status\`) and re-authenticate`,
        ...(method !== "GET" ? [WRITE_PERMISSION_HINT] : []),
      ]);
    }
    if (method !== "GET") {
      return new AxiError(`Google denied ${where}: ${message}${suffix}`, "AUTH_REQUIRED", [
        WRITE_PERMISSION_HINT,
        "Run `google-analytics-axi auth status` to see the credential and scopes",
      ]);
    }
    return new AxiError(`Google denied ${where}: ${message}${suffix}`, "AUTH_REQUIRED", [
      "The credential needs at least Viewer/Analyst (read) on the account or property",
      "Run `google-analytics-axi accounts` to list what this credential can see",
    ]);
  }
  if (status === 404) {
    return new AxiError(`Google Analytics resource not found (HTTP 404) for ${where}: ${message}`, "NOT_FOUND", [
      "Check the id against `google-analytics-axi accounts` output (properties/<id>)",
    ]);
  }
  if (status === 409) {
    return new AxiError(`Google reported a conflict (HTTP 409) for ${where}: ${message}${suffix}`, "API_ERROR", [
      "The resource may already exist; list it to confirm",
    ]);
  }
  if (status === 429) {
    return new AxiError(`Google Analytics quota exhausted (HTTP 429) for ${where}: ${message}`, "RATE_LIMITED", [
      surface === "data"
        ? "Check usage with `google-analytics-axi reports quota <property>`; Data API quotas reset at the top of the hour (Pacific time) and daily"
        : "The Admin API allows a fixed number of requests per project per minute; wait a minute and retry",
      "Narrow the request (fewer date ranges, dimensions) and use --limit to stay within quota",
    ]);
  }
  if (status === 500 || status === 503) {
    return new AxiError(`Google Analytics API internal error (HTTP ${status}) for ${where}: ${message}`, "API_ERROR", [
      "Retried once already; try again shortly",
    ]);
  }
  return new AxiError(`Google Analytics API HTTP ${status} for ${where}: ${message}${suffix}`, "API_ERROR");
}
