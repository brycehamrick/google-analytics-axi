import { existsSync, readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { AxiError } from "axi-sdk-js";

/**
 * Environment configuration and credential *discovery* (no network here).
 *
 * Precedence mirrors the MCP server's authentication surfaces, translated to
 * a CLI: a pre-minted access token (its per-request Bearer mode), an
 * Application Default Credentials file (its stdio ADC mode), the gcloud
 * well-known ADC file, the token `auth login` caches, or - on GCE/GKE/Cloud
 * Run - the metadata server (opt-in so desktop runs never wait on DNS).
 */

export const ENV_PREFIX = "GA";

export const ENV_KEYS = {
  accessToken: "GA_ACCESS_TOKEN",
  property: "GA_PROPERTY",
  readOnly: "GA_READ_ONLY",
  scopes: "GA_SCOPES",
  adminApiUrl: "GA_ADMIN_API_URL",
  dataApiUrl: "GA_DATA_API_URL",
  oauthTokenUrl: "GA_OAUTH_TOKEN_URL",
  oauthClientId: "GOOGLE_OAUTH_CLIENT_ID",
  oauthClientSecret: "GOOGLE_OAUTH_CLIENT_SECRET",
  timeoutMs: "GA_TIMEOUT_MS",
  cacheDir: "GA_CACHE_DIR",
  configDir: "GA_CONFIG_DIR",
  useMetadata: "GA_USE_METADATA",
  metadataHost: "GCE_METADATA_HOST",
  credentials: "GOOGLE_APPLICATION_CREDENTIALS",
} as const;

export const DEFAULT_ADMIN_API_URL = "https://analyticsadmin.googleapis.com";
export const DEFAULT_DATA_API_URL = "https://analyticsdata.googleapis.com";
export const DEFAULT_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_AUTH_BASE = "https://www.googleapis.com/auth/";
export const SCOPE_READ_ONLY = `${GOOGLE_AUTH_BASE}analytics.readonly`;
export const SCOPE_EDIT = `${GOOGLE_AUTH_BASE}analytics.edit`;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const LOGIN_CREDENTIALS_FILE = "credentials.json";

export type AuthMethod = "access-token" | "service-account" | "authorized-user" | "oauth-login" | "metadata" | "none";

export interface ServiceAccountKey {
  type: "service-account";
  clientEmail: string;
  privateKey: string;
}

export interface AuthorizedUserKey {
  type: "authorized-user";
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export type LoadedCredentials = ServiceAccountKey | AuthorizedUserKey;

export interface GaConfig {
  /** HTTPS base for the Admin API (no trailing slash). */
  apiUrlAdmin: string;
  /** HTTPS base for the Data API (no trailing slash). */
  apiUrlData: string;
  /** OAuth 2.0 token endpoint (service-account JWT exchange, refresh, login). */
  tokenUrl: string;
  authMethod: AuthMethod;
  /** Where the credential came from, for display only (env var name or `~/...` path). Never secret. */
  credentialSource?: string;
  /** Pre-minted bearer token from GA_ACCESS_TOKEN. */
  accessToken?: string;
  /** Parsed key file contents (service account or authorized user). */
  credentials?: LoadedCredentials;
  /** Metadata server host when authMethod is "metadata". */
  metadataHost?: string;
  /** Display name of the service account (its email) or "none"; shown by `auth status` only. */
  accountLabel?: string;
  /** OAuth scopes requested when minting tokens. */
  scopes: string[];
  /** GA_READ_ONLY: readonly scope only and every write refused locally. */
  readOnly: boolean;
  /** Values that must never reach stdout. */
  secrets: string[];
  /** GA_PROPERTY: default property for reporting commands (raw user input). */
  defaultProperty?: string;
  /** Token cache directory; undefined disables caching. */
  cacheDir?: string;
  /** Directory where `auth login` stores its refresh token. */
  configDir: string;
  timeoutMs: number;
}

/** Expand a leading ~ so key paths read naturally in shell config. */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return resolve(home, path.slice(2));
  return path;
}

/** Collapse a home-directory prefix to ~ for display (never for file access). */
export function collapseHome(path: string, home: string = homedir()): string {
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** HTTPS-only URL validation shared by the API and token endpoint overrides. */
export function validateHttpsUrl(raw: string, label: string, fallback: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AxiError(`${label} is not a valid URL: ${raw}`, "VALIDATION_ERROR", [
      `Unset it to use ${fallback}`,
    ]);
  }
  if (parsed.protocol !== "https:") {
    throw new AxiError(`${label} must use HTTPS, got protocol ${parsed.protocol}`, "VALIDATION_ERROR", [
      `The default endpoint is ${fallback}`,
    ]);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new AxiError(`${label} must not contain embedded credentials, query, or fragment`, "VALIDATION_ERROR");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function nonEmpty(raw: string | undefined, key: string): string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value.length === 0) {
    throw new AxiError(`${key} is set but empty`, "VALIDATION_ERROR", ["Unset it or export a real value"]);
  }
  return value;
}

export function parseBoolean(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  if (value === "" || value === "0" || value === "false" || value === "no" || value === "off") return false;
  return true;
}

/** Validate a scope list: full Google OAuth scope URLs, space or comma separated. */
export function parseScopes(raw: string): string[] {
  const scopes = raw
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (scopes.length === 0) {
    throw new AxiError(`${ENV_KEYS.scopes} is set but empty`, "VALIDATION_ERROR", [
      `Example: ${ENV_KEYS.scopes}="${SCOPE_READ_ONLY} ${SCOPE_EDIT}"`,
    ]);
  }
  for (const scope of scopes) {
    if (!scope.startsWith(GOOGLE_AUTH_BASE)) {
      throw new AxiError(`${ENV_KEYS.scopes} entries must start with ${GOOGLE_AUTH_BASE}, got: ${scope}`, "VALIDATION_ERROR", [
        `Example: ${ENV_KEYS.scopes}="${SCOPE_READ_ONLY}"`,
      ]);
    }
  }
  return [...new Set(scopes)];
}

export function defaultScopes(readOnly: boolean): string[] {
  return readOnly ? [SCOPE_READ_ONLY] : [SCOPE_READ_ONLY, SCOPE_EDIT];
}

export function resolveCacheDir(raw: string | undefined, env: NodeJS.ProcessEnv, appName: string): string | undefined {
  if (raw !== undefined) {
    if (raw.trim().toLowerCase() === "off") return undefined;
    if (raw.trim().length === 0) {
      throw new AxiError(`${ENV_KEYS.cacheDir} is set but empty`, "VALIDATION_ERROR", [
        "Set a directory path, or `off` to disable the token cache",
      ]);
    }
    return expandHome(raw.trim());
  }
  const base = env["XDG_CACHE_HOME"]?.trim() || join(homedir(), ".cache");
  return join(base, appName);
}

export function resolveConfigDir(raw: string | undefined, env: NodeJS.ProcessEnv, appName: string): string {
  if (raw !== undefined && raw.trim().length > 0) return expandHome(raw.trim());
  if (raw !== undefined) {
    throw new AxiError(`${ENV_KEYS.configDir} is set but empty`, "VALIDATION_ERROR");
  }
  const base = env["XDG_CONFIG_HOME"]?.trim() || join(homedir(), ".config");
  return join(base, appName);
}

/**
 * The file `gcloud auth application-default login` writes, following the
 * same lookup order as google-auth-library: CLOUDSDK_CONFIG, then the
 * platform default. Checked only when GOOGLE_APPLICATION_CREDENTIALS is unset.
 */
export function wellKnownAdcPath(env: NodeJS.ProcessEnv, home: string = homedir()): string | undefined {
  const candidates: string[] = [];
  const cloudConfig = env["CLOUDSDK_CONFIG"]?.trim();
  if (cloudConfig) candidates.push(join(cloudConfig, "application_default_credentials.json"));
  if (platform() === "win32") {
    const appData = env["APPDATA"]?.trim();
    if (appData) candidates.push(join(appData, "gcloud", "application_default_credentials.json"));
  } else if (platform() === "darwin") {
    candidates.push(join(home, ".config", "gcloud", "application_default_credentials.json"));
    candidates.push(join(home, "Library", "Application Support", "gcloud", "application_default_credentials.json"));
  } else {
    candidates.push(join(home, ".config", "gcloud", "application_default_credentials.json"));
  }
  return candidates.find((candidate) => existsSync(candidate));
}

/** Fields of a credentials file that identify the project or grant access. */
const SECRET_FIELDS = ["private_key", "private_key_id", "client_id", "client_secret", "refresh_token", "project_id"] as const;

interface LoadedFile {
  credentials: LoadedCredentials;
  accountLabel?: string;
  secrets: string[];
}

/**
 * Parse a Google credentials JSON (service account key, gcloud ADC, or the
 * file `auth login` writes). Fails fast with actionable guidance - before
 * any network call.
 */
export function loadCredentialsJson(text: string, sourceForErrors: string): LoadedFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AxiError(`credentials file is not valid JSON (${sourceForErrors}): ${message}`, "VALIDATION_ERROR", [
      "Re-download the key from the Google Cloud console, or re-run the login that created it",
    ]);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AxiError(`credentials file must contain a JSON object (${sourceForErrors})`, "VALIDATION_ERROR");
  }
  const record = parsed as Record<string, unknown>;
  const type = typeof record["type"] === "string" ? record["type"] : undefined;
  const str = (key: string): string | undefined => (typeof record[key] === "string" && record[key].length > 0 ? record[key] : undefined);

  const secrets: string[] = [];
  for (const field of SECRET_FIELDS) {
    const value = str(field);
    if (value) secrets.push(value);
  }

  const isServiceAccount = type === "service_account" || (type === undefined && str("client_email") !== undefined && str("private_key") !== undefined);
  const isAuthorizedUser = type === "authorized_user" || type === "authorized-user" || (type === undefined && str("refresh_token") !== undefined);

  if (type === "external_account") {
    throw new AxiError(
      "Workload identity federation files (type: external_account) are not supported",
      "VALIDATION_ERROR",
      [
        "Mint a token yourself and export it: export GA_ACCESS_TOKEN=$(gcloud auth print-access-token --scopes=https://www.googleapis.com/auth/analytics.readonly)",
        "On GCE/GKE/Cloud Run set GA_USE_METADATA=true instead",
      ],
    );
  }

  if (isServiceAccount) {
    const clientEmail = str("client_email");
    const privateKey = str("private_key");
    if (!clientEmail || !privateKey) {
      throw new AxiError("service account key is missing client_email or private_key", "VALIDATION_ERROR", [
        "Re-download the JSON key from the Google Cloud console (IAM & Admin > Service Accounts > Keys)",
      ]);
    }
    secrets.push(clientEmail);
    return {
      credentials: { type: "service-account", clientEmail, privateKey },
      accountLabel: clientEmail,
      secrets,
    };
  }

  if (isAuthorizedUser) {
    const clientId = str("client_id");
    const clientSecret = str("client_secret");
    const refreshToken = str("refresh_token");
    if (!clientId || !clientSecret || !refreshToken) {
      throw new AxiError(
        "authorized-user credentials are missing client_id, client_secret, or refresh_token",
        "VALIDATION_ERROR",
        ["Re-run `gcloud auth application-default login` or `google-analytics-axi auth login`"],
      );
    }
    return {
      credentials: {
        type: "authorized-user",
        clientId,
        clientSecret,
        refreshToken,
      },
      accountLabel: undefined,
      secrets,
    };
  }

  throw new AxiError(
    `credentials file has an unsupported type (${type ?? "none"}) (${sourceForErrors})`,
    "VALIDATION_ERROR",
    ["Expected a service account key (type: service_account) or user credentials (type: authorized_user)"],
  );
}

function readCredentialsFile(path: string, sourceLabel: string): LoadedFile {
  if (!existsSync(path)) {
    throw new AxiError(`credentials file not found: ${collapseHome(path)}`, "VALIDATION_ERROR", [
      `Check the ${sourceLabel} path, or create a service account key:`,
      "https://cloud.google.com/iam/docs/keys-create-delete",
    ]);
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AxiError(`cannot read credentials file ${collapseHome(path)}: ${message}`, "VALIDATION_ERROR");
  }
  return loadCredentialsJson(text, collapseHome(path));
}

/** Redact anything that looks like a Google credential or token from error text. */
export function redact(text: string, secrets: ReadonlyArray<string | undefined> = []): string {
  let out = text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "***");
  out = out.replace(/\bya29\.[A-Za-z0-9._-]+/g, "ya29.***");
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "***");
  out = out.replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, "***");
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g, "Bearer ***");
  out = out.replace(/\b4\/0[A-Za-z0-9_-]{20,}/g, "***");
  out = out.replace(/("(?:access_token|refresh_token|client_secret|private_key|token|secretValue)"\s*:\s*")[^"]+/gi, "$1***");
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join("***");
  }
  return out;
}

export function redactor(config: GaConfig): (text: string) => string {
  return (text) => redact(text, config.secrets);
}

export function resolveConfig(env: NodeJS.ProcessEnv = process.env, appName = "google-analytics-axi"): GaConfig {
  const apiUrlAdmin = validateHttpsUrl(
    nonEmpty(env[ENV_KEYS.adminApiUrl], ENV_KEYS.adminApiUrl) ?? DEFAULT_ADMIN_API_URL,
    ENV_KEYS.adminApiUrl,
    DEFAULT_ADMIN_API_URL,
  );
  const apiUrlData = validateHttpsUrl(
    nonEmpty(env[ENV_KEYS.dataApiUrl], ENV_KEYS.dataApiUrl) ?? DEFAULT_DATA_API_URL,
    ENV_KEYS.dataApiUrl,
    DEFAULT_DATA_API_URL,
  );
  const tokenUrl = validateHttpsUrl(
    nonEmpty(env[ENV_KEYS.oauthTokenUrl], ENV_KEYS.oauthTokenUrl) ?? DEFAULT_TOKEN_URL,
    ENV_KEYS.oauthTokenUrl,
    DEFAULT_TOKEN_URL,
  );

  const rawTimeout = env[ENV_KEYS.timeoutMs]?.trim();
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (rawTimeout !== undefined && rawTimeout.length > 0) {
    if (!/^\d+$/.test(rawTimeout)) {
      throw new AxiError(`${ENV_KEYS.timeoutMs} must be an integer, got: ${rawTimeout}`, "VALIDATION_ERROR");
    }
    timeoutMs = Number(rawTimeout);
    if (timeoutMs < 1_000 || timeoutMs > 600_000) {
      throw new AxiError(`${ENV_KEYS.timeoutMs} must be between 1000 and 600000`, "VALIDATION_ERROR");
    }
  }

  const readOnly = parseBoolean(env[ENV_KEYS.readOnly]);
  const rawScopes = nonEmpty(env[ENV_KEYS.scopes], ENV_KEYS.scopes);
  const scopes = rawScopes ? parseScopes(rawScopes) : defaultScopes(readOnly);
  const defaultProperty = nonEmpty(env[ENV_KEYS.property], ENV_KEYS.property);
  const cacheDir = resolveCacheDir(env[ENV_KEYS.cacheDir], env, appName);
  const configDir = resolveConfigDir(env[ENV_KEYS.configDir], env, appName);

  const config: GaConfig = {
    apiUrlAdmin,
    apiUrlData,
    tokenUrl,
    authMethod: "none",
    scopes,
    readOnly,
    secrets: [],
    cacheDir,
    configDir,
    timeoutMs,
    ...(defaultProperty ? { defaultProperty } : {}),
  };

  const rawToken = nonEmpty(env[ENV_KEYS.accessToken], ENV_KEYS.accessToken);
  const rawPath = nonEmpty(env[ENV_KEYS.credentials], ENV_KEYS.credentials);

  if (rawToken && rawPath) {
    throw new AxiError(
      `Set either ${ENV_KEYS.accessToken} or ${ENV_KEYS.credentials}, not both`,
      "VALIDATION_ERROR",
    );
  }

  if (rawToken) {
    config.authMethod = "access-token";
    config.credentialSource = ENV_KEYS.accessToken;
    config.accessToken = rawToken;
    config.secrets.push(rawToken);
    return config;
  }

  if (rawPath) {
    const path = expandHome(rawPath);
    if (!isAbsolute(path)) {
      throw new AxiError(`${ENV_KEYS.credentials} must be an absolute path, got: ${rawPath}`, "VALIDATION_ERROR", [
        "Use an absolute path such as ~/.config/gcp/analytics-sa.json",
      ]);
    }
    const loaded = readCredentialsFile(path, ENV_KEYS.credentials);
    config.authMethod = loaded.credentials.type;
    config.credentialSource = `${ENV_KEYS.credentials} (${collapseHome(path)})`;
    config.credentials = loaded.credentials;
    config.accountLabel = loaded.accountLabel;
    config.secrets.push(...loaded.secrets);
    return config;
  }

  const adcPath = wellKnownAdcPath(env);
  if (adcPath) {
    const loaded = readCredentialsFile(adcPath, "gcloud application-default credentials");
    config.authMethod = "authorized-user";
    config.credentialSource = `gcloud application-default credentials (${collapseHome(adcPath)})`;
    config.credentials = loaded.credentials;
    config.accountLabel = loaded.accountLabel;
    config.secrets.push(...loaded.secrets);
    return config;
  }

  const loginPath = join(config.configDir, LOGIN_CREDENTIALS_FILE);
  if (existsSync(loginPath)) {
    const loaded = readCredentialsFile(loginPath, "`auth login` credentials");
    if (loaded.credentials.type !== "authorized-user") {
      throw new AxiError(
        `expected user credentials from \`auth login\` but found type "${loaded.credentials.type}"`,
        "VALIDATION_ERROR",
        ["Run `google-analytics-axi auth logout` then `auth login` again"],
      );
    }
    config.authMethod = "oauth-login";
    config.credentialSource = `auth login (${collapseHome(loginPath)})`;
    config.credentials = loaded.credentials;
    config.accountLabel = loaded.accountLabel;
    config.secrets.push(...loaded.secrets);
    return config;
  }

  const metadataHost = nonEmpty(env[ENV_KEYS.metadataHost], ENV_KEYS.metadataHost);
  if (parseBoolean(env[ENV_KEYS.useMetadata]) || metadataHost) {
    config.authMethod = "metadata";
    config.metadataHost = metadataHost ?? "metadata.google.internal";
    config.credentialSource = `${metadataHost ? ENV_KEYS.metadataHost : ENV_KEYS.useMetadata} (${config.metadataHost})`;
    return config;
  }

  return config;
}
