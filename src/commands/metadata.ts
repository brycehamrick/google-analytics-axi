import type { AxiRenderable } from "../lib/output.js";
import { renderResult, stableRows } from "../lib/output.js";
import { commonFlags, forbidExtraPositionals, optionalPositional, parseFlags } from "../lib/args.js";
import { asRecordArray, asString, compact } from "../lib/coerce.js";
import { requireAuth } from "../lib/auth.js";
import { resolveProperty } from "../lib/property.js";
import type { CommandContext } from "../context.js";
import { BIN } from "./shared.js";

export const METADATA_HELP = `${BIN} metadata - dimensions and metrics available to a property

usage:
  metadata <property> [--all] [--api-name <prefix>] [--category <name>]

default output: the property's custom dimensions and custom metrics (the
google-analytics-mcp tool get_custom_dimensions_and_metrics) plus counts of
standard fields. --all lists every standard and custom field instead.

flags:
  --all                 every dimension and metric (hundreds of rows)
  --api-name <prefix>   filter by apiName prefix: customUser:, session, country, ...
  --category <name>     filter by UI category: User, Session, Event, E-commerce, Advertising, ...
  --json                raw API response

examples:
  ${BIN} metadata 123456789
  ${BIN} metadata 123456789 --all --api-name customUser:
  ${BIN} metadata 123456789 --all --api-name session
  ${BIN} metadata 123456789 --all --category "E-commerce" --json`;

const FLAGS = commonFlags({ all: { type: "boolean" }, "api-name": { type: "string" }, category: { type: "string" } });

interface FieldRow {
  api_name: string;
  ui_name: string | null;
  category: string | null;
  custom_definition: boolean;
}

function toRows(records: Array<Record<string, unknown>>): FieldRow[] {
  return records.map((record) => ({
    api_name: asString(record["apiName"]) ?? "",
    ui_name: asString(record["uiName"]) ?? null,
    category: asString(record["category"]) ?? null,
    custom_definition: record["customDefinition"] === true,
  }));
}

function scopeOf(apiName: string): string | null {
  const match = /^custom([A-Za-z]+):/.exec(apiName);
  return match ? match[1]!.toLowerCase() : null;
}

export async function metadataCommand(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const sub = args[0];
  if (sub === "--help" || sub === "help") return { help_text: METADATA_HELP };
  const commandPath = `${BIN} metadata`;
  const { values, positionals } = parseFlags(args, commandPath, FLAGS);
  const ref = resolveProperty(optionalPositional(positionals, 0), ctx.config.defaultProperty, commandPath);
  forbidExtraPositionals(positionals, 1, commandPath);
  requireAuth(ctx, commandPath);

  const payload = await ctx.client.request("GET", "data", "v1beta", `${ref.name}/metadata`, { commandPath });
  if (values["json"] === true) return renderResult(payload ?? {}, true);

  const all = values["all"] === true;
  const apiNamePrefix = typeof values["api-name"] === "string" ? values["api-name"].trim() : "";
  const category = typeof values["category"] === "string" ? values["category"].trim().toLowerCase() : "";
  const dimensions = toRows(asRecordArray(payload?.["dimensions"]));
  const metrics = toRows(asRecordArray(payload?.["metrics"]));

  const matches = (row: FieldRow): boolean =>
    (apiNamePrefix.length === 0 || row.api_name.toLowerCase().startsWith(apiNamePrefix.toLowerCase())) &&
    (category.length === 0 || (row.category ?? "").toLowerCase().includes(category));

  const out: Record<string, unknown> = { property: ref.id };
  if (all) {
    const dims = dimensions.filter(matches).map((row) => compact({ api_name: row.api_name, ui_name: row.ui_name, category: row.category, ...(row.custom_definition ? { custom: true } : {}) }));
    const mets = metrics.filter(matches).map((row) => compact({ api_name: row.api_name, ui_name: row.ui_name, category: row.category, ...(row.custom_definition ? { custom: true } : {}) }));
    out["dimensions_count"] = dims.length;
    out["metrics_count"] = mets.length;
    if (dims.length === 0 && mets.length === 0) out["result"] = "0 fields matched the filter";
    out["dimensions"] = stableRows(dims);
    out["metrics"] = stableRows(mets);
    out["help"] = [
      `Run \`${BIN} reports run ${ref.id} --dimensions <api_name> --metrics <api_name>\` with names from this list`,
      "Dimension and metric API names are stable; ui_name is what the GA interface shows",
    ];
    return renderResult(out, false);
  }

  const customDims = dimensions.filter((row) => row.custom_definition).map((row) => compact({ api_name: row.api_name, ui_name: row.ui_name, scope: scopeOf(row.api_name) }));
  const customMets = metrics.filter((row) => row.custom_definition).map((row) => compact({ api_name: row.api_name, ui_name: row.ui_name }));
  out["standard_dimensions"] = dimensions.length - customDims.length;
  out["standard_metrics"] = metrics.length - customMets.length;
  out["custom_dimensions"] = stableRows(customDims);
  out["custom_metrics"] = stableRows(customMets);
  if (customDims.length === 0 && customMets.length === 0) {
    out["result"] = "0 custom dimensions or metrics defined";
  }
  const help: string[] = [];
  if (customDims.length > 0) help.push(`Use in reports: \`${BIN} reports run ${ref.id} --dimensions ${(customDims[0]!["api_name"] as string)} --metrics eventCount\``);
  if (customMets.length > 0) help.push(`Custom metric: \`${BIN} reports run ${ref.id} --dimensions date --metrics ${(customMets[0]!["api_name"] as string)}\``);
  help.push(`Run \`${BIN} custom-dimensions list ${ref.id}\` / \`custom-metrics list ${ref.id}\` for definitions`);
  help.push(`Run \`${BIN} metadata ${ref.id} --all --api-name <prefix>\` to browse standard fields`);
  out["help"] = help;
  return renderResult(out, false);
}

