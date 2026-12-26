import { AxiError } from "axi-sdk-js";
import type { AxiRenderable } from "../lib/output.js";
import { renderResult, stableRows } from "../lib/output.js";
import { commonFlags, forbidExtraPositionals, mutationFlags, optionalInt, parseFlags } from "../lib/args.js";
import { asRecordArray, asString, asStringArray, compact } from "../lib/coerce.js";
import { requireAuth, requireMutation } from "../lib/auth.js";
import { LIMITS, enumFlag, identifier, maxText, trimmed } from "../lib/validate.js";
import type { CommandContext } from "../context.js";
import { BIN, idArg, propertyArg, unknownSubcommand, validateFields, viewOptions } from "./shared.js";

export const CUSTOM_METRICS_HELP = `${BIN} custom-metrics - custom metrics defined on a property

subcommands (read):
  custom-metrics list <property>       parameter, display name, unit, restricted type
  custom-metrics get <property> <id>

subcommands (write, require --confirm; needs the Editor role):
  custom-metrics create <property> --parameter <name> --display-name <n>
                                      [--unit STANDARD|CURRENCY|FEET|METERS|KILOMETERS|MILES|MS|SECONDS|MINUTES|HOURS]
                                      [--description <d>] [--restricted COST_DATA|REVENUE_DATA]
  custom-metrics update <property> <id> [--display-name <n>] [--description <d>] [--restricted <type>]
  custom-metrics archive <property> <id>   permanent; the apiName (customEvent:<name>) stays reserved

rules: parameter names are letters, digits and underscores, start with a
letter, at most 40 characters and are immutable; display name at most 82;
description at most 150. For reporting use the apiName from
\`metadata <property>\` in --metrics.

examples:
  ${BIN} custom-metrics list 123456789
  ${BIN} custom-metrics create 123456789 --parameter profit --display-name "Profit" --unit CURRENCY --confirm
  ${BIN} custom-metrics archive 123456789 4 --confirm`;

const UNITS = ["STANDARD", "CURRENCY", "FEET", "METERS", "KILOMETERS", "MILES", "MILLISECONDS", "SECONDS", "MINUTES", "HOURS"] as const;
const UNIT_ALIASES: Record<string, (typeof UNITS)[number]> = { MS: "MILLISECONDS", SEC: "SECONDS", SECS: "SECONDS", MIN: "MINUTES", MINS: "MINUTES", HR: "HOURS", HRS: "HOURS" };
const RESTRICTED = ["COST_DATA", "REVENUE_DATA"] as const;
const FIELDS = ["name", "description", "api_name", "created"] as const;

const LIST_FLAGS = commonFlags({ fields: { type: "string" }, limit: { type: "string" }, all: { type: "boolean" } });
const GET_FLAGS = commonFlags();
const CREATE_FLAGS = mutationFlags({
  parameter: { type: "string" },
  "display-name": { type: "string" },
  unit: { type: "string" },
  description: { type: "string" },
  restricted: { type: "string" },
});
const UPDATE_FLAGS = mutationFlags({ "display-name": { type: "string" }, description: { type: "string" }, restricted: { type: "string" } });
const ARCHIVE_FLAGS = mutationFlags();

const PATH = "customMetrics";
const idOf = (record: Record<string, unknown>): string => asString(record["name"])?.split("/").pop() ?? "";
const apiName = (record: Record<string, unknown>): string | null => {
  const parameter = asString(record["parameterName"]);
  return parameter ? `customEvent:${parameter}` : null;
};

function row(record: Record<string, unknown>, fields: readonly string[], commandPath: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: idOf(record),
    parameter: asString(record["parameterName"]) ?? null,
    display_name: asString(record["displayName"]) ?? null,
    unit: (asString(record["measurementUnit"]) ?? "").toLowerCase() || null,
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

function unitFlag(values: Record<string, unknown>): (typeof UNITS)[number] {
  const raw = trimmed(values, "unit") ?? "STANDARD";
  const upper = raw.toUpperCase();
  const unit = (UNIT_ALIASES[upper] ?? upper) as (typeof UNITS)[number];
  if (!(UNITS as readonly string[]).includes(unit)) {
    throw new AxiError(`--unit must be one of: ${UNITS.join(", ")} (got: ${raw})`, "VALIDATION_ERROR");
  }
  return unit;
}

export async function customMetricsCommand(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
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
      return { help_text: CUSTOM_METRICS_HELP };
    default:
      unknownSubcommand("custom-metrics", sub, ["list", "get", "create", "update", "archive"]);
  }
}

async function list(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} custom-metrics list`;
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
    out["result"] = "0 custom metrics defined";
    out["help"] = [`Run \`${BIN} custom-metrics create ${ref.id} --parameter <name> --display-name "<n>" --confirm\` to create one`];
    return renderResult(out, false);
  }
  out["custom_metrics"] = stableRows(records.map((record) => row(record, view.fields, commandPath)));
  out["help"] = [
    `Use the apiName in reports: \`${BIN} reports run ${ref.id} --dimensions date --metrics ${apiName(records[0]!) ?? "customEvent:<parameter>"}\``,
    `Run \`${BIN} custom-metrics get ${ref.id} ${idOf(records[0]!)}\` for one`,
    ...(pageToken ? ["More pages exist: rerun with --all"] : []),
  ];
  return renderResult(out, false);
}

async function get(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} custom-metrics get`;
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
      custom_metric: compact({
        ...row(record, ["name", "description", "api_name", "created"], commandPath),
        restricted: asStringArray(record["restrictedMetricType"])?.map((type) => type.replace(/^RESTRICTED_METRIC_TYPE_/, "")) ?? [],
      }),
      help: [`Run \`${BIN} custom-metrics update ${ref.id} ${id} --display-name "..." --confirm\` to rename`, `Run \`${BIN} custom-metrics archive ${ref.id} ${id} --confirm\` to retire it`],
    },
    false,
  );
}

async function create(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} custom-metrics create`;
  const { values, positionals } = parseFlags(args, commandPath, CREATE_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  forbidExtraPositionals(positionals, 1, commandPath);
  const parameter = trimmed(values, "parameter");
  const displayName = trimmed(values, "display-name");
  if (!parameter || !displayName) {
    throw new AxiError("custom-metrics create requires --parameter <name> and --display-name <n>", "VALIDATION_ERROR", [
      `Example: custom-metrics create ${ref.id} --parameter profit --display-name "Profit" --unit CURRENCY --confirm`,
    ]);
  }
  identifier(parameter, "--parameter", LIMITS.parameterName);
  maxText(displayName, "--display-name", LIMITS.displayName);
  const unit = unitFlag(values);
  const description = trimmed(values, "description");
  if (description) maxText(description, "--description", LIMITS.description);
  const restricted = enumFlag(values, "restricted", RESTRICTED);
  requireMutation(ctx, values, commandPath, `create custom metric ${parameter} ("${displayName}", ${unit}) on property ${ref.id}`);

  const body: Record<string, unknown> = { parameterName: parameter, displayName, scope: "EVENT", measurementUnit: unit };
  if (description) body["description"] = description;
  if (restricted) body["restrictedMetricType"] = [`RESTRICTED_METRIC_TYPE_${restricted}`];
  const payload = await ctx.client.request("POST", "admin", "v1beta", `${ref.name}/${PATH}`, { body, commandPath });
  return renderResult(
    {
      created: compact({ id: idOf(payload ?? {}), parameter, display_name: displayName, unit, description, restricted, api_name: apiName(payload ?? {}) }),
      help: [`Data appears in reports after collection starts: \`${BIN} reports run ${ref.id} --dimensions date --metrics ${apiName(payload ?? {}) ?? `customEvent:${parameter}`}\``],
    },
    values["json"] === true,
  );
}

async function update(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} custom-metrics update`;
  const { values, positionals } = parseFlags(args, commandPath, UPDATE_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "id", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <id>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);
  const displayName = trimmed(values, "display-name");
  const description = trimmed(values, "description");
  const restricted = enumFlag(values, "restricted", RESTRICTED);
  if (!displayName && !description && !restricted) {
    throw new AxiError("custom-metrics update needs --display-name, --description or --restricted", "VALIDATION_ERROR");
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
  if (restricted) {
    body["restrictedMetricType"] = [`RESTRICTED_METRIC_TYPE_${restricted}`];
    mask.push("restricted_metric_type");
  }
  requireMutation(ctx, values, commandPath, `update custom metric ${id} on property ${ref.id}: ${mask.join(", ")}`);
  await ctx.client.request("PATCH", "admin", "v1beta", `${ref.name}/${PATH}/${encodeURIComponent(id)}`, { query: { updateMask: mask.join(",") }, body, commandPath });
  return renderResult({ updated: compact({ id, ...body }), help: [`Run \`${BIN} custom-metrics get ${ref.id} ${id}\` to verify`] }, values["json"] === true);
}

async function archive(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} custom-metrics archive`;
  const { values, positionals } = parseFlags(args, commandPath, ARCHIVE_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "id", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <id>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);
  requireMutation(ctx, values, commandPath, `archive custom metric ${id} on property ${ref.id} (permanent; historical data stays queryable)`);
  await ctx.client.request("POST", "admin", "v1beta", `${ref.name}/${PATH}/${encodeURIComponent(id)}:archive`, { body: {}, commandPath });
  return renderResult({ archived: { id }, help: [`Run \`${BIN} custom-metrics list ${ref.id}\` to confirm`] }, values["json"] === true);
}
