import { AxiError } from "axi-sdk-js";
import type { AxiRenderable } from "../lib/output.js";
import { renderResult, stableRows } from "../lib/output.js";
import { commonFlags, forbidExtraPositionals, mutationFlags, optionalInt, parseFlags } from "../lib/args.js";
import { asNumber, asRecord, asRecordArray, asString, compact } from "../lib/coerce.js";
import { snippet } from "../lib/truncate.js";
import { requireAuth, requireMutation } from "../lib/auth.js";
import { LIMITS, dateOrder, enumFlag, googleDate, maxText, trimmed } from "../lib/validate.js";
import type { CommandContext } from "../context.js";
import { BIN, idArg, propertyArg, unknownSubcommand, validateFields, viewOptions } from "./shared.js";

export const ANNOTATIONS_HELP = `${BIN} annotations - reporting data annotations (notes on dates in the GA UI)

Annotations record releases, campaign launches or traffic anomalies on a date
or date range so they show up on charts. Admin API v1alpha.

subcommands (read):
  annotations list <property>            title, date(s), color, description
  annotations get <property> <id>

subcommands (write, require --confirm):
  annotations create <property> --title <t> --start <date> [--end <date>]
                                      [--color PURPLE|BROWN|BLUE|GREEN|RED|CYAN] [--description <d>]
  annotations update <property> <id>     [--title <t>] [--start <date>] [--end <date>]
                                      [--color <c>] [--description <d>] [--no-end]
  annotations delete <property> <id>

rules: title at most 60 characters; description at most 150; dates are
YYYY-MM-DD; --end must be on or after --start. ORANGE is reserved by Google
Analytics for system-generated annotations.

examples:
  ${BIN} annotations list 123456789
  ${BIN} annotations create 123456789 --title "Spring sale" --start 2026-04-01 --end 2026-04-07 --color GREEN --confirm
  ${BIN} annotations create 123456789 --title "Homepage redesign" --start 2026-05-12 --description "New nav and checkout" --confirm
  ${BIN} annotations delete 123456789 5 --confirm`;

/** ORANGE is reserved by Google Analytics for system-generated annotations. */
export const COLORS = ["PURPLE", "BROWN", "BLUE", "GREEN", "RED", "CYAN"] as const;
const FIELDS = ["name", "description", "system_generated"] as const;

const LIST_FLAGS = commonFlags({ fields: { type: "string" }, limit: { type: "string" }, all: { type: "boolean" } });
const GET_FLAGS = commonFlags({ full: { type: "boolean" } });
const CREATE_FLAGS = mutationFlags({ title: { type: "string" }, start: { type: "string" }, end: { type: "string" }, color: { type: "string" }, description: { type: "string" } });
const UPDATE_FLAGS = mutationFlags({ title: { type: "string" }, start: { type: "string" }, end: { type: "string" }, color: { type: "string" }, description: { type: "string" }, "no-end": { type: "boolean" } });
const DELETE_FLAGS = mutationFlags();

const VERSION = "v1alpha";
const PATH = "reportingDataAnnotations";
const idOf = (record: Record<string, unknown>): string => asString(record["name"])?.split("/").pop() ?? "";

function dateOf(value: unknown): string | null {
  const record = asRecord(value);
  if (!record) return null;
  const y = asNumber(record["year"]);
  const m = asNumber(record["month"]);
  const d = asNumber(record["day"]);
  return y !== undefined && m !== undefined && d !== undefined ? `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` : null;
}

function dates(record: Record<string, unknown>): string | null {
  const range = asRecord(record["annotationDateRange"]);
  if (range) {
    const start = dateOf(range["startDate"]);
    const end = dateOf(range["endDate"]);
    return start && end ? (start === end ? start : `${start}..${end}`) : null;
  }
  return dateOf(record["annotationDate"]);
}

function row(record: Record<string, unknown>, fields: readonly string[], commandPath: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: idOf(record),
    title: asString(record["title"]) ?? null,
    dates: dates(record),
    color: (asString(record["color"]) ?? "").toLowerCase() || null,
    description: snippet(asString(record["description"]), 60) ?? null,
  };
  for (const name of fields) {
    switch (name) {
      case "name":
        out["name"] = asString(record["name"]) ?? null;
        break;
      case "description":
        out["description"] = asString(record["description"]) ?? null;
        break;
      case "system_generated":
        out["system_generated"] = record["systemGenerated"] === true;
        break;
      default:
        throw new AxiError(`--fields: unknown field ${name}`, "VALIDATION_ERROR", [`${commandPath} --fields accepts: ${FIELDS.join(", ")}`]);
    }
  }
  return out;
}

export async function annotationsCommand(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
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
    case "delete":
      return remove(rest, ctx);
    case undefined:
    case "--help":
    case "help":
      return { help_text: ANNOTATIONS_HELP };
    default:
      unknownSubcommand("annotations", sub, ["list", "get", "create", "update", "delete"]);
  }
}

async function list(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} annotations list`;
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
  const payload = await ctx.client.request("GET", "admin", VERSION, `${ref.name}/${PATH}`, { query: { pageSize: limit, pageToken }, commandPath });
    records.push(...asRecordArray(payload?.[PATH]));
    pageToken = asString(payload?.["nextPageToken"]);
    pages += 1;
  } while (all && pageToken && pages < 50);
  if (view.json) return renderResult({ [PATH]: records, ...(pageToken ? { nextPageToken: pageToken } : {}) }, true);

  const userCreated = records.filter((record) => record["systemGenerated"] !== true).length;
  const out: Record<string, unknown> = { property: ref.id, count: records.length, user_created: userCreated };
  if (records.length === 0) {
    out["result"] = "0 annotations";
    out["help"] = [`Run \`${BIN} annotations create ${ref.id} --title "..." --start <date> --confirm\` to add one`];
    return renderResult(out, false);
  }
  out["annotations"] = stableRows(records.map((record) => row(record, view.fields, commandPath)));
  out["help"] = [
    `Run \`${BIN} annotations create ${ref.id} --title "..." --start <date> --confirm\` to add one`,
    `Annotations explain spikes in \`reports run ${ref.id} --dimensions date --metrics sessions\``,
  ];
  return renderResult(out, false);
}

async function get(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} annotations get`;
  const { values, positionals } = parseFlags(args, commandPath, GET_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "id", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <id>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);
  const payload = await ctx.client.request("GET", "admin", VERSION, `${ref.name}/${PATH}/${encodeURIComponent(id)}`, { commandPath });
  if (values["json"] === true) return renderResult(payload ?? {}, true);
  const record = payload ?? {};
  return renderResult(
    {
      annotation: compact({
        id,
        title: asString(record["title"]) ?? null,
        dates: dates(record),
        color: (asString(record["color"]) ?? "").toLowerCase() || null,
        description: values["full"] === true ? asString(record["description"]) : snippet(asString(record["description"]), 200),
        system_generated: record["systemGenerated"] === true ? true : undefined,
      }),
      help: [
        record["systemGenerated"] === true ? "System-generated annotations cannot be edited" : `Run \`${BIN} annotations update ${ref.id} ${id} --title "..." --confirm\` to edit`,
        `Run \`${BIN} annotations delete ${ref.id} ${id} --confirm\` to remove it`,
      ],
    },
    false,
  );
}

function dateFlag(values: Record<string, unknown>, name: string): string | undefined {
  const raw = trimmed(values, name);
  if (raw === undefined) return undefined;
  googleDate(raw, `--${name}`);
  return raw;
}

async function create(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} annotations create`;
  const { values, positionals } = parseFlags(args, commandPath, CREATE_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  forbidExtraPositionals(positionals, 1, commandPath);
  const title = trimmed(values, "title");
  const start = dateFlag(values, "start");
  if (!title || !start) {
    throw new AxiError("annotations create requires --title and --start <date>", "VALIDATION_ERROR", [
      `Example: annotations create ${ref.id} --title "Launch" --start 2026-04-01 --confirm`,
    ]);
  }
  maxText(title, "--title", LIMITS.annotationTitle);
  const end = dateFlag(values, "end");
  if (end) dateOrder(start, end, "--start", "--end");
  const color = enumFlag(values, "color", COLORS, "BLUE")!;
  const description = trimmed(values, "description");
  if (description) maxText(description, "--description", LIMITS.annotationDescription);
  requireMutation(ctx, values, commandPath, `create annotation "${title}" on ${start}${end ? `..${end}` : ""} (${color}) for property ${ref.id}`);

  const body: Record<string, unknown> = { title, color };
  if (description) body["description"] = description;
  if (end) body["annotationDateRange"] = { startDate: googleDate(start, "--start"), endDate: googleDate(end, "--end") };
  else body["annotationDate"] = googleDate(start, "--start");
  const payload = await ctx.client.request("POST", "admin", VERSION, `${ref.name}/${PATH}`, { body, commandPath });
  return renderResult(
    { created: compact({ id: idOf(payload ?? {}), title, dates: dates(payload ?? {}), color, description }), help: [`Run \`${BIN} annotations list ${ref.id}\` to verify`] },
    values["json"] === true,
  );
}

async function update(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} annotations update`;
  const { values, positionals } = parseFlags(args, commandPath, UPDATE_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "id", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <id>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);
  const title = trimmed(values, "title");
  const start = dateFlag(values, "start");
  const end = dateFlag(values, "end");
  const noEnd = values["no-end"] === true;
  const color = enumFlag(values, "color", COLORS);
  const description = trimmed(values, "description");
  if (!title && !start && !end && !noEnd && !color && !description) {
    throw new AxiError("annotations update needs at least one of --title, --start, --end, --no-end, --color, --description", "VALIDATION_ERROR");
  }
  if (start && end) dateOrder(start, end, "--start", "--end");

  const body: Record<string, unknown> = {};
  const mask: string[] = [];
  if (title) {
    body["title"] = maxText(title, "--title", LIMITS.annotationTitle);
    mask.push("title");
  }
  if (description) {
    body["description"] = maxText(description, "--description", LIMITS.annotationDescription);
    mask.push("description");
  }
  if (color) {
    body["color"] = color;
    mask.push("color");
  }
  // A date change replaces the whole date / date-range slot.
  if (noEnd && start) body["annotationDate"] = googleDate(start, "--start");
  else if (noEnd) body["annotationDate"] = {};
  else if (start && end) body["annotationDateRange"] = { startDate: googleDate(start, "--start"), endDate: googleDate(end, "--end") };
  else if (start) body["annotationDate"] = googleDate(start, "--start");
  if (noEnd || start) mask.push(noEnd || !end ? "annotation_date" : "annotation_date_range");
  requireMutation(ctx, values, commandPath, `update annotation ${id} on property ${ref.id}: ${mask.join(", ")}`);
  await ctx.client.request("PATCH", "admin", VERSION, `${ref.name}/${PATH}/${encodeURIComponent(id)}`, { query: { updateMask: mask.join(",") }, body, commandPath });
  return renderResult({ updated: compact({ id, ...body }), help: [`Run \`${BIN} annotations get ${ref.id} ${id}\` to verify`] }, values["json"] === true);
}

async function remove(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} annotations delete`;
  const { values, positionals } = parseFlags(args, commandPath, DELETE_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "id", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <id>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);
  requireMutation(ctx, values, commandPath, `delete annotation ${id} on property ${ref.id}`);
  await ctx.client.request("DELETE", "admin", VERSION, `${ref.name}/${PATH}/${encodeURIComponent(id)}`, { commandPath });
  return renderResult({ deleted: { id }, help: [`Run \`${BIN} annotations list ${ref.id}\` to confirm`] }, values["json"] === true);
}
