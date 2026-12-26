import { AxiError } from "axi-sdk-js";
import type { AxiRenderable } from "../lib/output.js";
import { renderResult } from "../lib/output.js";
import { commonFlags, optionalInt, parseFlags, stringList, type FlagValues } from "../lib/args.js";
import { GOOGLE_AUTH_BASE, collapseHome, defaultScopes, parseScopes } from "../lib/env.js";
import type { CommandContext } from "../context.js";
import { revokeLogin, runLogin, saveLoginCredentials } from "../api/oauth-login.js";
import { BIN, unknownSubcommand } from "./shared.js";

export const AUTH_HELP = `${BIN} auth - which Google credential the CLI uses

subcommands:
  auth status              method, source, scopes, token cache (never prints secrets)
  auth login               Google sign-in in a browser; caches a refresh token (0600)
  auth logout              revoke the cached refresh token and delete it

flags (login):
  --client-id <id>         default GOOGLE_OAUTH_CLIENT_ID
  --client-secret <secret> default GOOGLE_OAUTH_CLIENT_SECRET
  --scopes "<url url>"     default analytics.readonly + analytics.edit (readonly under GA_READ_ONLY)
  --port <n>               loopback redirect port (default: a free port)
  --no-browser             print the consent URL instead of opening a browser
  --timeout <seconds>      how long to wait for the callback (default 300)

Credential precedence: GA_ACCESS_TOKEN, GOOGLE_APPLICATION_CREDENTIALS (service
account key or gcloud user credentials), the gcloud application-default file,
the auth login token, then the metadata server (GA_USE_METADATA). Service
account keys are the simplest: export GOOGLE_APPLICATION_CREDENTIALS and add
the service account email as a user on the Google Analytics account.

Create an OAuth client of type "Desktop app" (Google Cloud console > APIs &
Services > Credentials) for auth login. Its refresh token is stored under
GA_CONFIG_DIR (default ~/.config/google-analytics-axi/credentials.json).

examples:
  ${BIN} auth status
  ${BIN} auth login
  ${BIN} auth login --no-browser --port 8080
  ${BIN} auth logout`;

const STATUS_FLAGS = commonFlags();
const LOGIN_FLAGS = commonFlags({
  "client-id": { type: "string" },
  "client-secret": { type: "string" },
  scopes: { type: "string" },
  port: { type: "string" },
  "no-browser": { type: "boolean" },
  timeout: { type: "string" },
});
const LOGOUT_FLAGS = commonFlags();

export async function authCommand(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "status":
      return authStatus(rest, ctx);
    case "login":
      return authLogin(rest, ctx);
    case "logout":
      return authLogout(rest, ctx);
    case undefined:
    case "--help":
    case "help":
      return { help_text: AUTH_HELP };
    default:
      unknownSubcommand("auth", sub, ["status", "login", "logout"]);
  }
}

function shortScopes(scopes: readonly string[]): string[] {
  return scopes.map((scope) => scope.replace(GOOGLE_AUTH_BASE, ""));
}

function cacheLabel(ctx: CommandContext): string {
  const cache = ctx.client.auth.cacheStatus();
  if (ctx.config.authMethod === "none") return "not applicable (no credential)";
  if (ctx.config.authMethod === "access-token") return "not applicable (static token)";
  if (!cache) return "disabled (GA_CACHE_DIR=off)";
  return cache.cached ? `cached (expires ${cache.expiresAt})` : "empty (the next command mints one)";
}

async function authStatus(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} auth status`;
  const { values } = parseFlags(args, commandPath, STATUS_FLAGS);
  const config = ctx.config;
  const out: Record<string, unknown> = {
    method: config.authMethod,
    source: config.credentialSource ?? "none",
  };
  if (config.accountLabel) out["account"] = config.accountLabel;
  out["scopes"] = shortScopes(config.scopes);
  out["read_only"] = config.readOnly;
  if (config.defaultProperty) out["default_property"] = config.defaultProperty;
  out["token_cache"] = cacheLabel(ctx);
  out["token_endpoint"] = config.tokenUrl;

  const help: string[] = [];
  if (config.authMethod === "none") {
    help.push("Export GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json (simplest)");
    help.push(`Or run \`${BIN} auth login\` with GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET`);
    help.push("Or export GA_ACCESS_TOKEN=<pre-minted token>");
  } else {
    help.push(`Run \`${BIN} accounts\` to verify the credential can see your properties`);
    help.push(`Run \`${BIN} auth login\` to switch to your own Google account (refresh token cached locally)`);
  }
  if (config.readOnly) help.push("GA_READ_ONLY is set: every write is refused locally");
  out["help"] = help;
  return renderResult(out, values["json"] === true);
}

/** Flag value, else the named env var. Neither is ever echoed. */
function pickSecret(values: FlagValues, flag: string, config: { secrets: string[] }, envName: string): string | undefined {
  const fromFlag = typeof values[flag] === "string" ? (values[flag] as string).trim() : undefined;
  const value = fromFlag || process.env[envName]?.trim();
  if (value) config.secrets.push(value);
  return value || undefined;
}

async function authLogin(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} auth login`;
  const { values } = parseFlags(args, commandPath, LOGIN_FLAGS);
  const clientId = pickSecret(values, "client-id", ctx.config, "GOOGLE_OAUTH_CLIENT_ID");
  const clientSecret = pickSecret(values, "client-secret", ctx.config, "GOOGLE_OAUTH_CLIENT_SECRET");
  if (!clientId || !clientSecret) {
    throw new AxiError("auth login needs an OAuth client (Desktop app) id and secret", "VALIDATION_ERROR", [
      "Create one at Google Cloud console > APIs & Services > Credentials > Create credentials > OAuth client ID > Desktop app",
      "Pass --client-id/--client-secret or export GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET",
    ]);
  }
  const scopesRaw = stringList(values, "scopes");
  const scopes = scopesRaw.length > 0 ? parseScopes(scopesRaw.join(" ")) : defaultScopes(ctx.config.readOnly);
  const port = optionalInt(values, "port", { min: 0, max: 65_535 });
  const timeoutSeconds = optionalInt(values, "timeout", { min: 10, max: 3_600 }) ?? 300;
  const json = values["json"] === true;

  const result = await runLogin(
    {
      clientId,
      clientSecret,
      scopes,
      tokenUrl: ctx.config.tokenUrl,
      ...(port !== undefined ? { port } : {}),
      noBrowser: values["no-browser"] === true,
      timeoutMs: timeoutSeconds * 1_000,
    },
    { write: (chunk) => process.stderr.write(chunk) },
  );
  const path = saveLoginCredentials(ctx.config.configDir, result.credentials);
  return renderResult(
    {
      logged_in: {
        method: "oauth-login",
        stored: collapseHome(path),
        scopes: shortScopes(result.grantedScopes),
      },
      help: [
        `${BIN} now uses this account when GOOGLE_APPLICATION_CREDENTIALS and GA_ACCESS_TOKEN are unset`,
        `Run \`${BIN} auth status\` to confirm, then \`${BIN} accounts\` to list properties`,
      ],
    },
    json,
  );
}

async function authLogout(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} auth logout`;
  const { values } = parseFlags(args, commandPath, LOGOUT_FLAGS);
  const result = await revokeLogin(ctx.config.configDir);
  const note =
    result.removed && ctx.config.authMethod !== "oauth-login"
      ? "the active credential was not the login token, so the next run still uses it"
      : undefined;
  return renderResult(
    {
      logged_out: {
        removed: result.removed,
        revoked_at_google: result.revoked,
        ...(note ? { note } : {}),
      },
      help: [
        result.removed
          ? `Run \`${BIN} auth login\` to sign in again`
          : `No cached login token was found under ${collapseHome(ctx.config.configDir)}`,
      ],
    },
    values["json"] === true,
  );
}
