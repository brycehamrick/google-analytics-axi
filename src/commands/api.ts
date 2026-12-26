import { AxiError } from "axi-sdk-js";
import type { AxiRenderable } from "../lib/output.js";
import { renderResult } from "../lib/output.js";
import { commonFlags, forbidExtraPositionals, mutationFlags, oneOf, parseFlags, parseJsonFlag, requirePositional, stringList, type FlagDefinition } from "../lib/args.js";
import { requireAuth, requireWrite } from "../lib/auth.js";
import type { ApiSurface, ApiVersion } from "../api/client.js";
import { CATALOG } from "../api/catalog.js";
import type { CommandContext } from "../context.js";
import { BIN } from "./shared.js";

export const API_HELP = `${BIN} api - raw REST escape hatch for every Admin API and Data API method

usage:
  api get <admin|data>/<v1beta|v1alpha>/<path> [--query k=v,k2=v2]
  api post|patch|delete <admin|data>/<v1beta|v1alpha>/<path> [--body <json>] [--query k=v]
      (write methods require --confirm; read-like verbs such as :runReport do not)

<path> is relative to the versioned base:
  admin -> https://analyticsadmin.googleapis.com/<version>
  data  -> https://analyticsdata.googleapis.com/<version>
Examples: admin/v1beta/accountSummaries, admin/v1beta/properties/123456789/googleAdsLinks,
data/v1beta/properties/123456789:runReport. Property ids may be bare numbers.
Use this for endpoints or request shapes without a first-class command; the
full list is in \`resources\` and docs/API-COVERAGE.md.

examples:
  ${BIN} api get admin/v1beta/properties/123456789/dataRetentionSettings
  ${BIN} api get admin/v1alpha/accounts/123/accessBindings --query page_size=50
  ${BIN} api post admin/v1beta/properties/123456789/dataStreams/5/measurementProtocolSecrets --body '{"displayName":"cli"}' --confirm
  ${BIN} api post data/v1beta/properties/123456789:batchRunReports --body '{"requests":[{"dimensions":[{"name":"date"}],"metrics":[{"name":"sessions"}]}]}'
  ${BIN} api delete admin/v1beta/properties/123456789/firebaseLinks/7 --confirm`;

const GET_FLAGS = commonFlags({ query: { type: "string" } });
const WRITE_FLAGS = mutationFlags({ body: { type: "string" }, query: { type: "string" } });
const METHODS = ["get", "post", "patch", "delete"] as const;

/** Verbs that compute rather than mutate: POSTed, but no --confirm needed. */
export const READ_LIKE_VERBS = new Set([
  "runReport",
  "runRealtimeReport",
  "runPivotReport",
  "runFunnelReport",
  "batchRunReports",
  "batchRunPivotReports",
  "checkCompatibility",
  "runAccessReport",
  "searchChangeHistoryEvents",
  "query",
  "chat",
  "preview",
  "batchGet",
]);

const SURFACE_PATTERN = /^(admin|data)\/(v1beta|v1alpha)\/(.+)$/;

export function splitApiPath(path: string): { surface: ApiSurface; version: ApiVersion; path: string } {
  const match = SURFACE_PATTERN.exec(path.replace(/^\/+/, ""));
  if (!match) {
    throw new AxiError(
      `path must start with admin/v1beta, admin/v1alpha, data/v1beta or data/v1alpha, got: ${path}`,
      "VALIDATION_ERROR",
      ["Example: admin/v1beta/accountSummaries or data/v1beta/properties/<id>:runReport"],
    );
  }
  return { surface: match[1] as ApiSurface, version: match[2] as ApiVersion, path: match[3]! };
}

export function isReadLike(path: string): boolean {
  const verb = path.split(":")[1];
  return verb !== undefined && READ_LIKE_VERBS.has(verb);
}

/** First-class command for this HTTP method + path, if the catalog has one. */
export function curatedForPath(method: string, surface: ApiSurface, version: ApiVersion, path: string): string | undefined {
  const target = `/${version}/${path.replace(/\/$/, "")}`;
  const entry = CATALOG.find((item) => {
    if (!item.curated || item.api !== surface || item.version !== version || item.httpMethod !== method) return false;
    const regex = new RegExp(`^${item.path.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{[a-zA-Z]+\}/g, "[^/]+")}$`);
    return regex.test(target);
  });
  return entry?.curated;
}

export async function apiCommand(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const method = oneOf({ method: args[0] }, "method", METHODS);
  if (!method) return { help_text: API_HELP };
  const rest = args.slice(1);
  const commandPath = `${BIN} api ${method}`;
  const flags: Record<string, FlagDefinition> = method === "get" ? GET_FLAGS : WRITE_FLAGS;
  const { values, positionals } = parseFlags(rest, commandPath, flags);
  const rawPath = requirePositional(positionals, 0, "admin|data/<version>/<path>", commandPath);
  forbidExtraPositionals(positionals, 1, commandPath);

  const { surface, version, path } = splitApiPath(rawPath);
  const readLike = method !== "get" && isReadLike(path);

  const query: Record<string, string> = {};
  for (const pair of stringList(values, "query")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) {
      throw new AxiError(`--query entries must be key=value, got: ${pair}`, "VALIDATION_ERROR");
    }
    query[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }

  let body: unknown;
  if (method === "post" || method === "patch") {
    body = parseJsonFlag(values, "body", { allowArray: true });
    if (body === undefined) {
      throw new AxiError(`api ${method} requires --body <json>`, "VALIDATION_ERROR");
    }
  }
  requireAuth(ctx, commandPath);
  if (method !== "get" && !readLike) {
    const preview = `${method.toUpperCase()} ${surface}/${version}/${path}${body !== undefined ? ` with ${JSON.stringify(body).slice(0, 160)}` : ""}`;
    requireWrite(ctx, commandPath, preview);
    if (values["confirm"] !== true) {
      throw new AxiError(`${commandPath} requires --confirm to proceed`, "VALIDATION_ERROR", [`Would ${preview}`, "Rerun with --confirm to apply"]);
    }
  }

  const payload = await ctx.client.request(method.toUpperCase(), surface, version, path, { query, body, commandPath });
  if (values["json"] === true) return renderResult(payload ?? {}, true);
  const curated = curatedForPath(method.toUpperCase(), surface, version, path);
  const out: Record<string, unknown> = {
    request: `${method.toUpperCase()} ${surface}/${version}/${path}`,
    response: payload ?? { result: "empty response" },
  };
  out["help"] = [
    ...(curated ? [`Prefer the first-class command: \`${BIN} ${curated}\``] : []),
    "Prefer a dedicated command when one exists (`google-analytics-axi resources --curated`)",
    "Reference: docs/API-COVERAGE.md in the package, or https://developers.google.com/analytics",
  ];
  return renderResult(out, false);
}
