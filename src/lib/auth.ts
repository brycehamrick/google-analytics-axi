import { AxiError } from "axi-sdk-js";
import type { CommandContext } from "../context.js";

/** Fail fast with actionable guidance when no credential source is configured. */
export function requireAuth(ctx: CommandContext, commandPath: string): void {
  if (ctx.config.authMethod === "none") {
    throw new AxiError(`${commandPath} needs Google credentials`, "AUTH_REQUIRED", [
      "Easiest: export GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json (the service account needs a role on the GA account/property)",
      "Or a pre-minted token: export GA_ACCESS_TOKEN=$(gcloud auth print-access-token --scopes=https://www.googleapis.com/auth/analytics.readonly)",
      "Or `google-analytics-axi auth login` with a Desktop OAuth client (GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET)",
    ]);
  }
}

/**
 * Refuse writes under GA_READ_ONLY before any network call. The readonly
 * OAuth scope also blocks them server-side; this keeps the refusal local,
 * instant, and explicit (the MCP server's `--allow-write` equivalent).
 */
export function requireWrite(ctx: CommandContext, commandPath: string, action: string): void {
  if (ctx.config.readOnly) {
    throw new AxiError(
      `${commandPath} refused: GA_READ_ONLY is set`,
      "VALIDATION_ERROR",
      [`Would ${action}`, "Unset GA_READ_ONLY to allow writes"],
    );
  }
  if (!ctx.config.scopes.some((scope) => scope.endsWith("/analytics.edit") || scope.endsWith("/analytics.manage.users"))) {
    // GA_SCOPES was narrowed to readonly by hand; the API would 403 anyway.
    throw new AxiError(
      `${commandPath} refused: GA_SCOPES does not include analytics.edit`,
      "VALIDATION_ERROR",
      [`Would ${action}`, "Add https://www.googleapis.com/auth/analytics.edit to GA_SCOPES and re-authenticate"],
    );
  }
}

/** Credentials, then the read-only gate, then intent - so setup errors surface first. */
export function requireMutation(ctx: CommandContext, values: Record<string, unknown>, commandPath: string, preview: string): void {
  requireAuth(ctx, commandPath);
  requireWrite(ctx, commandPath, preview);
  if (values["confirm"] !== true) {
    throw new AxiError(`${commandPath} requires --confirm to proceed`, "VALIDATION_ERROR", [
      `Would ${preview}`,
      "Rerun with --confirm to apply",
    ]);
  }
}
