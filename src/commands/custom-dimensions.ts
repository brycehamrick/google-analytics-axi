import { AxiError } from "axi-sdk-js";
import type { AxiRenderable } from "../lib/output.js";
import { renderResult, stableRows } from "../lib/output.js";
import { commonFlags, forbidExtraPositionals, mutationFlags, optionalInt, parseFlags } from "../lib/args.js";
import { asRecordArray, asString, compact } from "../lib/coerce.js";
import { requireAuth, requireMutation } from "../lib/auth.js";
import { LIMITS, enumFlag, identifier, maxText, trimmed } from "../lib/validate.js";
import type { CommandContext } from "../context.js";
import { BIN, idArg, propertyArg, unknownSubcommand, validateFields, viewOptions } from "./shared.js";

export const CUSTOM_DIMENSIONS_HELP = `${BIN} custom-dimensions - event-scoped, user-scoped and item-scoped custom dimensions

subcommands (read):
  custom-dimensions list <property>       parameter, display name, scope, ads personalization
  custom-dimensions get <property> <id>

subcommands (write, require --confirm; needs the Editor role):
  custom-dimensions create <property> --parameter <name> [--scope EVENT|USER|ITEM]
                                           [--display-name <n>] [--description <d>] [--no-ads-personalization]
  custom-dimensions update <property> <id> [--display-name <n>] [--description <d>]
                                           [--no-ads-personalization|--ads-personalization]
  custom-dimensions archive <property> <id>   permanent; the apiName (customEvent:<name>) stays reserved

rules: parameter names are letters, digits and underscores, start with a
letter, at most 40 characters (24 for USER scope) and are immutable; display
name at most 82 (defaults to the parameter); description at most 150;
--no-ads-personalization is only valid for USER scope. For reporting use the
apiName from \`metadata <property>\` in --dimensions.

examples:
  ${BIN} custom-dimensions list 123456789
  ${BIN} custom-dimensions create 123456789 --parameter plan_tier --confirm
  ${BIN} custom-dimensions create 123456789 --parameter plan_tier --scope USER --display-name "Plan tier" --no-ads-personalization --confirm
  ${BIN} custom-dimensions archive 123456789 7 --confirm`;

const SCOPES = ["EVENT", "USER", "ITEM"] as const;
const FIELDS = ["name", "description", "api_name", "created"] as const;

const LIST_FLAGS = commonFlags({ fields: { type: "string" }, limit: { type: "string" }, all: { type: "boolean" } });
const GET_FLAGS = commonFlags();
const CREATE_FLAGS = mutationFlags({
  parameter: { type: "string" },
  scope: { type: "string" },
  "display-name": { type: "string" },
  description: { type: "string" },
  "no-ads-personalization": { type: "boolean" },
});
const UPDATE_FLAGS = mutationFlags({
  "display-name": { type: "string" },
  description: { type: "string" },
  "no-ads-personalization": { type: "boolean" },
  "ads-personalization": { type: "boolean" },
});
const ARCHIVE_FLAGS = mutationFlags();

const idOf = (record: Record<string, unknown>): string => asString(record["name"])?.split("/").pop() ?? "";

function row(record: Record<string, unknown>, fields: readonly string[], commandPath: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: idOf(record),
    parameter: asString(record["parameterName"]) ?? null,
    display_name: asString(record["displayName"]) ?? null,
    scope: (asString(record["scope"]) ?? "").toLowerCase() || null,
  };
  for (const name of fields) {
    switch (name) {
      case "name":
        out["name"] = asString(record["name"]) ?? null;
        break;
      case "description":
        out["description"] = asString(record["description"]) ?? null;
        break;
      case "api_name":
        out["api_name"] = apiName(record);
        break;
      case "created":
        out["created"] = asString(record["createTime"]) ?? null;
        break;
      default:
        throw new AxiError(`--fields: unknown field ${name}`, "VALIDATION_ERROR", [`${commandPath} --fields accepts: ${FIELDS.join(", ")}`]);
    }
  }
  return out;
}

/** Reporting apiName: customEvent:<parameter>, customUser:<parameter> or customItem:<parameter>. */
export function apiName(record: Record<string, unknown>): string | null {
  const parameter = asString(record["parameterName"]);
  const scope = (asString(record["scope"]) ?? "").replace(/^DIMENSION_SCOPE_/, "").toUpperCase();
  if (!parameter || !scope) return null;
  return `custom${scope.charAt(0)}${scope.slice(1).toLowerCase()}:${parameter}`;
}

export async function customDimensionsCommand(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "list":
      return list(rest, ctx);
    case "get":
      return get(rest, ctx);
    case "create":
      return create(rest, ctx);
    case "update":
      return update(rest, ctx);
    case "archive":
      return archive(rest, ctx);
    case undefined:
    case "--help":
    case "help":
      return { help_text: CUSTOM_DIMENSIONS_HELP };
    default:
      unknownSubcommand("custom-dimensions", sub, ["list", "get", "create", "update", "archive"]);
  }
}

const PATH = "customDimensions";

async function list(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} custom-dimensions list`;
  const { values, positionals } = parseFlags(args, commandPath, LIST_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  forbidExtraPositionals(positionals, 1, commandPath);
  const view = viewOptions(values);
  validateFields(view.fields, FIELDS, commandPath);
  requireAuth(ctx, commandPath);
  const limit = optionalInt(values, "limit", { min: 1, max: 200 }) ?? 50;
  const all = values["all"] === true;

  const records: Array<Record<string, unknown>> = [];
  let pageToken: string | undefined;
  let pages = 0;
  do {
    requireAuth(ctx, commandPath);
  const payload = await ctx.client.request("GET", "admin", "v1beta", `${ref.name}/${PATH}`, { query: { pageSize: limit, pageToken }, commandPath });
    records.push(...asRecordArray(payload?.[PATH]));
    pageToken = asString(payload?.["nextPageToken"]);
    pages += 1;
  } while (all && pageToken && pages < 50);
  if (view.json) return renderResult({ [PATH]: records, ...(pageToken ? { nextPageToken: pageToken } : {}) }, true);

  const out: Record<string, unknown> = { property: ref.id, count: records.length };
  if (records.length === 0) {
    out["result"] = "0 custom dimensions defined";
    out["help"] = [`Run \`${BIN} custom-dimensions create ${ref.id} --parameter <name> --confirm\` to create one`];
    return renderResult(out, false);
  }
  out["custom_dimensions"] = stableRows(records.map((record) => row(record, view.fields, commandPath)));
  out["help"] = [
    `Run \`${BIN} custom-dimensions get ${ref.id} ${idOf(records[0]!)}\` for one`,
    `Use the apiName in reports: \`${BIN} reports run ${ref.id} --dimensions ${apiName(records[0]!) ?? "customEvent:<parameter>"} --metrics eventCount\``,
    ...(pageToken ? ["More pages exist: rerun with --all"] : []),
  ];
  return renderResult(out, false);
}

async function get(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} custom-dimensions get`;
  const { values, positionals } = parseFlags(args, commandPath, GET_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "id", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <id>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);
  const payload = await ctx.client.request("GET", "admin", "v1beta", `${ref.name}/${PATH}/${encodeURIComponent(id)}`, { commandPath });
  if (values["json"] === true) return renderResult(payload ?? {}, true);
  const record = payload ?? {};
  return renderResult(
    {
      custom_dimension: compact({
        ...row(record, ["name", "description", "api_name", "created"], commandPath),
        ads_personalization_allowed: record["disallowAdsPersonalization"] === true ? false : true,
      }),
      help: [`Run \`${BIN} custom-dimensions update ${ref.id} ${id} --display-name "..." --confirm\` to rename`, `Run \`${BIN} custom-dimensions archive ${ref.id} ${id} --confirm\` to retire it`],
    },
    false,
  );
}

async function create(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} custom-dimensions create`;
  const { values, positionals } = parseFlags(args, commandPath, CREATE_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  forbidExtraPositionals(positionals, 1, commandPath);
  const parameter = trimmed(values, "parameter");
  if (!parameter) throw new AxiError("custom-dimensions create requires --parameter <name>", "VALIDATION_ERROR", [`Example: custom-dimensions create ${ref.id} --parameter plan_tier --confirm`]);
  const scope = enumFlag(values, "scope", SCOPES, "EVENT")!;
  identifier(parameter, "--parameter", scope === "USER" ? LIMITS.userParameterName : LIMITS.parameterName);
  const displayNameRaw = trimmed(values, "display-name");
  const displayName = maxText(displayNameRaw ?? parameter, "--display-name", LIMITS.displayName);
  const description = trimmed(values, "description");
  if (description) maxText(description, "--description", LIMITS.description);
  const disallow = values["no-ads-personalization"] === true;
  if (disallow && scope !== "USER") {
    throw new AxiError("--no-ads-personalization is only valid for USER scope", "VALIDATION_ERROR");
  }
  requireMutation(ctx, values, commandPath, `create ${scope}-scoped custom dimension ${parameter} ("${displayName}") on property ${ref.id}`);

  const body: Record<string, unknown> = { parameterName: parameter, displayName, scope, disallowAdsPersonalization: disallow };
  if (description) body["description"] = description;
  const payload = await ctx.client.request("POST", "admin", "v1beta", `${ref.name}/${PATH}`, { body, commandPath });
  return renderResult(
    {
      created: compact({ id: idOf(payload ?? {}), parameter, display_name: displayName, scope, description, api_name: apiName(payload ?? {}) }),
      help: [`Data appears in reports after collection starts: \`${BIN} reports run ${ref.id} --dimensions ${apiName(payload ?? {}) ?? `custom${scope.charAt(0)}${scope.slice(1).toLowerCase()}:${parameter}`} --metrics eventCount\``],
    },
    values["json"] === true,
  );
}

async function update(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} custom-dimensions update`;
  const { values, positionals } = parseFlags(args, commandPath, UPDATE_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "id", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <id>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);
  const displayName = trimmed(values, "display-name");
  const description = trimmed(values, "description");
  const noAds = values["no-ads-personalization"] === true;
  const ads = values["ads-personalization"] === true;
  if (noAds && ads) throw new AxiError("pass either --no-ads-personalization or --ads-personalization, not both", "VALIDATION_ERROR");
  if (!displayName && !description && !noAds && !ads) {
    throw new AxiError("custom-dimensions update needs --display-name, --description or an ads-personalization flag", "VALIDATION_ERROR");
  }
  const body: Record<string, unknown> = {};
  const mask: string[] = [];
  if (displayName) {
    body["displayName"] = maxText(displayName, "--display-name", LIMITS.displayName);
    mask.push("display_name");
  }
  if (description) {
    body["description"] = maxText(description, "--description", LIMITS.description);
    mask.push("description");
  }
  if (noAds || ads) {
    body["disallowAdsPersonalization"] = noAds;
    mask.push("disallow_ads_personalization");
  }
  requireMutation(ctx, values, commandPath, `update custom dimension ${id} on property ${ref.id}: ${mask.join(", ")}`);
  await ctx.client.request("PATCH", "admin", "v1beta", `${ref.name}/${PATH}/${encodeURIComponent(id)}`, { query: { updateMask: mask.join(",") }, body, commandPath });
  return renderResult({ updated: compact({ id, ...body }), help: [`Run \`${BIN} custom-dimensions get ${ref.id} ${id}\` to verify`] }, values["json"] === true);
}

async function archive(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} custom-dimensions archive`;
  const { values, positionals } = parseFlags(args, commandPath, ARCHIVE_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "id", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <id>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);
  requireMutation(ctx, values, commandPath, `archive custom dimension ${id} on property ${ref.id} (permanent; historical data stays queryable)`);
  await ctx.client.request("POST", "admin", "v1beta", `${ref.name}/${PATH}/${encodeURIComponent(id)}:archive`, { body: {}, commandPath });
  return renderResult({ archived: { id }, help: [`Run \`${BIN} custom-dimensions list ${ref.id}\` to confirm`] }, values["json"] === true);
}
