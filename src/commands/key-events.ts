import { AxiError } from "axi-sdk-js";
import type { AxiRenderable } from "../lib/output.js";
import { renderResult, stableRows } from "../lib/output.js";
import { commonFlags, forbidExtraPositionals, mutationFlags, optionalInt, parseFlags } from "../lib/args.js";
import { asNumber, asRecord, asRecordArray, asString, compact } from "../lib/coerce.js";
import { requireAuth, requireMutation } from "../lib/auth.js";
import { currencyFlag, enumFlag, identifier, numberFlag, trimmed } from "../lib/validate.js";
import type { CommandContext } from "../context.js";
import { BIN, idArg, propertyArg, unknownSubcommand, validateFields, viewOptions } from "./shared.js";

export const KEY_EVENTS_HELP = `${BIN} key-events - key events (formerly conversions) on a property

subcommands (read):
  key-events list <property>            eventName, counting method, default value, custom, deletable
  key-events get <property> <id>        one key event

subcommands (write, require --confirm):
  key-events create <property> --event <name> [--counting ONCE_PER_EVENT|ONCE_PER_SESSION]
                                        [--value <n> --currency <c>]
  key-events update <property> <id>     [--counting <method>] [--value <n> --currency <c>] [--clear-value]
  key-events delete <property> <id>

rules: event names are letters, digits and underscores, start with a letter,
at most 40 characters; --value and --currency go together. For key event
*numbers* use \`reports run\` with a conversion metric or \`reports conversions\`.

examples:
  ${BIN} key-events list 123456789
  ${BIN} key-events create 123456789 --event referral_click --confirm
  ${BIN} key-events create 123456789 --event purchase --counting ONCE_PER_SESSION --value 9.99 --currency USD --confirm
  ${BIN} key-events update 123456789 3 --counting ONCE_PER_SESSION --confirm
  ${BIN} key-events delete 123456789 3 --confirm`;

const COUNTING_METHODS = ["ONCE_PER_EVENT", "ONCE_PER_SESSION"] as const;
const EVENT_FIELDS = ["name", "created", "deletable"] as const;

const LIST_FLAGS = commonFlags({ fields: { type: "string" }, limit: { type: "string" }, all: { type: "boolean" } });
const GET_FLAGS = commonFlags();
const CREATE_FLAGS = mutationFlags({ event: { type: "string" }, counting: { type: "string" }, value: { type: "string" }, currency: { type: "string" } });
const UPDATE_FLAGS = mutationFlags({ counting: { type: "string" }, value: { type: "string" }, currency: { type: "string" }, "clear-value": { type: "boolean" } });
const DELETE_FLAGS = mutationFlags();

function idOf(record: Record<string, unknown>): string {
  return asString(record["name"])?.split("/").pop() ?? "";
}

function defaultValue(record: Record<string, unknown>): string | number | null {
  const value = asRecord(record["defaultValue"]);
  const numeric = value ? asNumber(value["numericValue"]) : undefined;
  if (numeric === undefined) return null;
  const currency = asString(value?.["currencyCode"]);
  return currency ? `${numeric} ${currency}` : numeric;
}

function keyEventRow(record: Record<string, unknown>, fields: readonly string[], commandPath: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: idOf(record),
    event: asString(record["eventName"]) ?? null,
    counting: (asString(record["countingMethod"]) ?? "").replace(/^ONCE_PER_/, "").toLowerCase() || null,
    default_value: defaultValue(record),
  };
  for (const name of fields) {
    switch (name) {
      case "name":
        out["name"] = asString(record["name"]) ?? null;
        break;
      case "created":
        out["created"] = asString(record["createTime"]) ?? null;
        break;
      case "deletable":
        out["deletable"] = record["deletable"] === true;
        break;
      default:
        throw new AxiError(`--fields: unknown field ${name}`, "VALIDATION_ERROR", [`${commandPath} --fields accepts: ${EVENT_FIELDS.join(", ")}`]);
    }
  }
  return out;
}

export async function keyEventsCommand(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "list":
      return keyEventsList(rest, ctx);
    case "get":
      return keyEventsGet(rest, ctx);
    case "create":
      return keyEventsCreate(rest, ctx);
    case "update":
      return keyEventsUpdate(rest, ctx);
    case "delete":
      return keyEventsDelete(rest, ctx);
    case undefined:
    case "--help":
    case "help":
      return { help_text: KEY_EVENTS_HELP };
    default:
      unknownSubcommand("key-events", sub, ["list", "get", "create", "update", "delete"]);
  }
}

async function keyEventsList(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} key-events list`;
  const { values, positionals } = parseFlags(args, commandPath, LIST_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  forbidExtraPositionals(positionals, 1, commandPath);
  const view = viewOptions(values);
  validateFields(view.fields, EVENT_FIELDS, commandPath);
  requireAuth(ctx, commandPath);
  const limit = optionalInt(values, "limit", { min: 1, max: 200 }) ?? 50;
  const all = values["all"] === true;

  const records: Array<Record<string, unknown>> = [];
  let pageToken: string | undefined;
  let pages = 0;
  do {
    requireAuth(ctx, commandPath);
  const payload = await ctx.client.request("GET", "admin", "v1beta", `${ref.name}/keyEvents`, { query: { pageSize: limit, pageToken }, commandPath });
    records.push(...asRecordArray(payload?.["keyEvents"]));
    pageToken = asString(payload?.["nextPageToken"]);
    pages += 1;
  } while (all && pageToken && pages < 50);
  if (view.json) return renderResult({ keyEvents: records, ...(pageToken ? { nextPageToken: pageToken } : {}) }, true);

  const out: Record<string, unknown> = { property: ref.id, count: records.length };
  if (records.length === 0) {
    out["result"] = "0 key events defined";
    out["help"] = [`Run \`${BIN} key-events create ${ref.id} --event <name> --confirm\` to mark an event as a key event`];
    return renderResult(out, false);
  }
  out["key_events"] = stableRows(records.map((record) => keyEventRow(record, view.fields, commandPath)));
  out["help"] = [
    ...records.slice(0, 2).map((record) => `Run \`${BIN} key-events get ${ref.id} ${idOf(record)}\` for ${asString(record["eventName"]) ?? "a key event"}`),
    ...(pageToken ? [`More pages exist: rerun with --all`] : []),
    `Run \`${BIN} reports conversions ${ref.id} --dimensions defaultChannelGroup --metrics allConversionsByInteractionDate\` for key event numbers`,
  ];
  return renderResult(out, false);
}

async function keyEventsGet(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} key-events get`;
  const { values, positionals } = parseFlags(args, commandPath, GET_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "id", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <id>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);

  const payload = await ctx.client.request("GET", "admin", "v1beta", `${ref.name}/keyEvents/${encodeURIComponent(id)}`, { commandPath });
  if (values["json"] === true) return renderResult(payload ?? {}, true);
  return renderResult(
    {
      key_event: compact({ ...keyEventRow(payload ?? {}, ["name", "created", "deletable"], commandPath), custom: payload?.["custom"] === true ? true : undefined }),
      help: [
        `Run \`${BIN} key-events update ${ref.id} ${id} --counting ONCE_PER_SESSION --confirm\` to change how it counts`,
        `Run \`${BIN} key-events delete ${ref.id} ${id} --confirm\` to remove it`,
      ],
    },
    false,
  );
}

function parseDefaultValue(values: Record<string, unknown>, commandPath: string): number | undefined {
  const value = numberFlag(values, "value");
  const currency = currencyFlag(values, "currency");
  if ((value === undefined) !== (currency === undefined)) {
    throw new AxiError("--value and --currency must be given together", "VALIDATION_ERROR", [
      `Example: key-events create <property> --event purchase --value 9.99 --currency USD --confirm`,
      `See \`${commandPath} --help\``,
    ]);
  }
  return value;
}

async function keyEventsCreate(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} key-events create`;
  const { values, positionals } = parseFlags(args, commandPath, CREATE_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  forbidExtraPositionals(positionals, 1, commandPath);
  const event = trimmed(values, "event");
  if (!event) throw new AxiError("key-events create requires --event <name>", "VALIDATION_ERROR", [`Example: key-events create ${ref.id} --event referral_click --confirm`]);
  identifier(event, "--event", 40);
  const counting = enumFlag(values, "counting", COUNTING_METHODS, "ONCE_PER_EVENT")!;
  const value = parseDefaultValue(values, commandPath);
  const currency = currencyFlag(values, "currency");
  requireMutation(ctx, values, commandPath, `mark "${event}" as a key event on property ${ref.id} (${counting}${value !== undefined ? `, default ${value} ${currency}` : ""})`);

  const body: Record<string, unknown> = { eventName: event, countingMethod: counting };
  if (value !== undefined) body["defaultValue"] = { numericValue: value, currencyCode: currency };
  const payload = await ctx.client.request("POST", "admin", "v1beta", `${ref.name}/keyEvents`, { body, commandPath });
  return renderResult(
    {
      created: compact({ id: idOf(payload ?? {}), event, counting, default_value: value, currency }),
      help: [
        `Run \`${BIN} key-events list ${ref.id}\` to verify`,
        `Run \`${BIN} reports conversions ${ref.id} --dimensions date --metrics allConversionsByInteractionDate --conversion-actions <id>\` once data flows`,
      ],
    },
    values["json"] === true,
  );
}

async function keyEventsUpdate(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} key-events update`;
  const { values, positionals } = parseFlags(args, commandPath, UPDATE_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "id", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <id>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);
  const counting = enumFlag(values, "counting", COUNTING_METHODS);
  const value = parseDefaultValue(values, commandPath);
  const currency = currencyFlag(values, "currency");
  const clear = values["clear-value"] === true;
  if (!counting && value === undefined && !clear) {
    throw new AxiError("key-events update needs --counting, --value/--currency or --clear-value", "VALIDATION_ERROR");
  }
  const changes: string[] = [];
  if (counting) changes.push(`counting ${counting}`);
  if (value !== undefined) changes.push(`default ${value} ${currency}`);
  if (clear) changes.push("clear default value");
  requireMutation(ctx, values, commandPath, `update key event ${id} on property ${ref.id}: ${changes.join(", ")}`);

  const body: Record<string, unknown> = {};
  const mask: string[] = [];
  if (counting) {
    body["countingMethod"] = counting;
    mask.push("counting_method");
  }
  if (value !== undefined) {
    body["defaultValue"] = { numericValue: value, currencyCode: currency };
    mask.push("default_value");
  }
  if (clear) {
    body["defaultValue"] = null;
    mask.push("default_value");
  }
  const payload = await ctx.client.request("PATCH", "admin", "v1beta", `${ref.name}/keyEvents/${encodeURIComponent(id)}`, {
    query: { updateMask: mask.join(",") },
    body,
    commandPath,
  });
  return renderResult({ updated: compact({ id, event: asString(payload?.["eventName"]), counting, default_value: value, currency, cleared: clear || undefined }), help: [`Run \`${BIN} key-events get ${ref.id} ${id}\` to verify`] }, values["json"] === true);
}

async function keyEventsDelete(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} key-events delete`;
  const { values, positionals } = parseFlags(args, commandPath, DELETE_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "id", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <id>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);
  requireMutation(ctx, values, commandPath, `delete key event ${id} on property ${ref.id}`);
  await ctx.client.request("DELETE", "admin", "v1beta", `${ref.name}/keyEvents/${encodeURIComponent(id)}`, { commandPath });
  return renderResult({ deleted: { id }, help: [`Run \`${BIN} key-events list ${ref.id}\` to confirm`] }, values["json"] === true);
}

