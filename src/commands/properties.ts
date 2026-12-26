import { AxiError } from "axi-sdk-js";
import type { AxiRenderable } from "../lib/output.js";
import { renderResult, stableRows } from "../lib/output.js";
import {
  commonFlags,
  forbidExtraPositionals,
  mutationFlags,
  optionalInt,
  optionalPositional,
  parseFlags,
  requiredString,
  type FlagValues,
} from "../lib/args.js";
import { asRecordArray, asString, compact } from "../lib/coerce.js";
import { requireAuth, requireMutation } from "../lib/auth.js";
import { parseAccountRef, resolveProperty, type ResourceRef } from "../lib/property.js";
import type { CommandContext } from "../context.js";
import { BIN, unknownSubcommand, validateFields, viewOptions } from "./shared.js";

export const PROPERTIES_HELP = `${BIN} properties - GA4 properties

subcommands (read):
  properties list --account <id>      the account's properties: display name, type, time zone
  properties get <property>           one property: time zone, currency, industry, data retention,
                                      stream and key event counts (pre-computed)

subcommands (write, require --confirm):
  properties create --account <id> --name <n> [--time-zone <tz>] [--currency <c>] [--industry <i>]
  properties update <property> [--display-name <n>] [--time-zone <tz>] [--currency <c>] [--industry <i>]
  properties delete <property>        soft-deletes (trash for 35 days)

<property> is a numeric id (or properties/<id>); GA_PROPERTY supplies a default.

examples:
  ${BIN} properties list --account 123456
  ${BIN} properties get 123456789
  ${BIN} properties create --account 123456 --name "New site" --time-zone America/New_York --confirm
  ${BIN} properties update 123456789 --display-name "Main site" --confirm`;

const LIST_FLAGS = commonFlags({
  account: { type: "string" },
  fields: { type: "string" },
  limit: { type: "string" },
  all: { type: "boolean" },
});
const GET_FLAGS = commonFlags({ full: { type: "boolean" } });
const CREATE_FLAGS = mutationFlags({
  account: { type: "string" },
  name: { type: "string" },
  "time-zone": { type: "string" },
  currency: { type: "string" },
  industry: { type: "string" },
});
const UPDATE_FLAGS = mutationFlags({
  "display-name": { type: "string" },
  "time-zone": { type: "string" },
  currency: { type: "string" },
  industry: { type: "string" },
});
const DELETE_FLAGS = mutationFlags();

const PROPERTY_FIELDS = ["type", "industry", "currency", "created", "updated", "account"] as const;

function propertyRow(record: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const id = asString(record["name"])?.replace(/^properties\//, "") ?? null;
  const out: Record<string, unknown> = { id, display_name: asString(record["displayName"]) ?? null, time_zone: asString(record["timeZone"]) ?? null };
  for (const name of fields) {
    switch (name) {
      case "type":
        out["type"] = (asString(record["propertyType"]) ?? "").replace(/^PROPERTY_TYPE_/, "").toUpperCase() || null;
        break;
      case "industry":
        out["industry"] = asString(record["industryCategory"]) ?? null;
        break;
      case "currency":
        out["currency"] = asString(record["currencyCode"]) ?? null;
        break;
      case "created":
        out["created"] = asString(record["createTime"]) ?? null;
        break;
      case "updated":
        out["updated"] = asString(record["updateTime"]) ?? null;
        break;
      case "account":
        out["account"] = asString(record["parent"])?.replace(/^accounts\//, "") ?? null;
        break;
      default:
        throw new AxiError(`--fields: unknown field ${name}`, "VALIDATION_ERROR", [`--fields accepts: ${PROPERTY_FIELDS.join(", ")}`]);
    }
  }
  return out;
}

export async function propertiesCommand(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "list":
      return propertiesList(rest, ctx);
    case "get":
      return propertiesGet(rest, ctx);
    case "create":
      return propertiesCreate(rest, ctx);
    case "update":
      return propertiesUpdate(rest, ctx);
    case "delete":
      return propertiesDelete(rest, ctx);
    case undefined:
    case "--help":
    case "help":
      return { help_text: PROPERTIES_HELP };
    default:
      unknownSubcommand("properties", sub, ["list", "get", "create", "update", "delete"]);
  }
}

async function propertiesList(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} properties list`;
  const { values } = parseFlags(args, commandPath, LIST_FLAGS);
  const accountRaw = requiredString(values, "account", commandPath);
  const account = parseAccountRef(accountRaw, "--account");
  const view = viewOptions(values);
  const limit = optionalInt(values, "limit", { min: 1, max: 200 }) ?? 50;
  const all = values["all"] === true;
  validateFields(view.fields, PROPERTY_FIELDS, commandPath);
  requireAuth(ctx, commandPath);

  const records: Array<Record<string, unknown>> = [];
  let pageToken: string | undefined;
  let pages = 0;
  do {
    const payload = await ctx.client.request("GET", "admin", "v1beta", "properties", {
      query: { filter: `parent:${account.name}`, pageSize: limit, pageToken },
      commandPath,
    });
    records.push(...asRecordArray(payload?.["properties"]));
    pageToken = asString(payload?.["nextPageToken"]);
    pages += 1;
  } while (all && pageToken && pages < 50);
  if (view.json) {
    return renderResult({ account: account.id, properties: records, ...(pageToken ? { nextPageToken: pageToken } : {}) }, true);
  }
  const out: Record<string, unknown> = { account: account.id, count: records.length, properties: stableRows(records.map((record) => propertyRow(record, view.fields))) };
  if (records.length === 0) {
    out["result"] = `0 properties under account ${account.id}`;
    out["help"] = [`Run \`${BIN} properties create --account ${account.id} --name "..." --confirm\` to create one`];
  } else {
    out["help"] = [
      ...records.slice(0, 2).map((record) => `Run \`${BIN} properties get ${asString(record["name"])?.replace(/^properties\//, "")}\` for ${asString(record["displayName"]) ?? "a property"}`),
      ...(pageToken ? [`More pages exist: rerun with --all or --limit ${Math.min(limit * 2, 200)}`] : []),
    ];
  }
  return renderResult(out, false);
}

/** Extra cheap calls for the detail view; each degrades to a note on failure. */
async function propertyExtras(ctx: CommandContext, ref: ResourceRef, commandPath: string): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const [retention, streams, keyEvents] = await Promise.allSettled([
    ctx.client.request("GET", "admin", "v1beta", `${ref.name}/dataRetentionSettings`, { commandPath }),
    ctx.client.request("GET", "admin", "v1beta", `${ref.name}/dataStreams`, { query: { pageSize: 50 }, commandPath }),
    ctx.client.request("GET", "admin", "v1beta", `${ref.name}/keyEvents`, { query: { pageSize: 200 }, commandPath }),
  ]);
  if (retention.status === "fulfilled" && retention.value) {
    const settings = retention.value;
    out["data_retention"] = compact({
      event_data: (asString(settings["eventDataRetention"]) ?? "").replace(/^DATA_RETENTION_/, "").toLowerCase() || null,
      user_data: (asString(settings["userDataRetention"]) ?? "").replace(/^DATA_RETENTION_/, "").toLowerCase() || null,
      reset_on_new_activity: settings["resetUserDataOnNewActivity"] === true ? true : undefined,
    });
  } else {
    out["data_retention"] = "unavailable";
  }
  if (streams.status === "fulfilled") {
    const list = asRecordArray(streams.value?.["dataStreams"]);
    out["streams"] = list.length;
    out["stream_types"] = [
      ...new Set(
        list
          .map((stream) => (asString(stream["type"]) ?? "").replace(/_DATA_STREAM$/, "").replace(/_APP$/, "").toLowerCase())
          .filter((type) => type.length > 0 && type !== "unspecified"),
      ),
    ];
  } else {
    out["streams"] = "unknown";
  }
  if (keyEvents.status === "fulfilled") {
    out["key_events"] = asRecordArray(keyEvents.value?.["keyEvents"]).length;
  } else {
    out["key_events"] = "unknown";
  }
  return out;
}

async function propertiesGet(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} properties get`;
  const { values, positionals } = parseFlags(args, commandPath, GET_FLAGS);
  const ref = resolveProperty(optionalPositional(positionals, 0), ctx.config.defaultProperty, commandPath);
  forbidExtraPositionals(positionals, 1, commandPath);
  requireAuth(ctx, commandPath);

  const payload = await ctx.client.request("GET", "admin", "v1beta", ref.name, { commandPath });
  if (values["json"] === true) return renderResult(payload ?? {}, true);
  const record = payload ?? {};
  const extras = await propertyExtras(ctx, ref, commandPath);
  return renderResult(
    {
      property: compact({
        id: ref.id,
        display_name: asString(record["displayName"]) ?? null,
        type: (asString(record["propertyType"]) ?? "").replace(/^PROPERTY_TYPE_/, "").toLowerCase() || null,
        time_zone: asString(record["timeZone"]) ?? null,
        currency: asString(record["currencyCode"]) ?? null,
        industry: asString(record["industryCategory"]) ?? null,
        account: asString(record["parent"])?.replace(/^accounts\//, "") ?? null,
        created: asString(record["createTime"]) ?? null,
        updated: asString(record["updateTime"]) ?? null,
        ...(record["deleteTime"] ? { deleted: true, delete_time: record["deleteTime"] } : {}),
      }),
      ...extras,
      help: [
        `Run \`${BIN} key-events list ${ref.id}\` for key event definitions`,
        `Run \`${BIN} custom-dimensions list ${ref.id}\` and \`custom-metrics list ${ref.id}\` for custom fields`,
        `Run \`${BIN} data-streams list ${ref.id}\` for measurement ids and update tags`,
        `Run \`${BIN} reports run ${ref.id} --dimensions date --metrics sessions,activeUsers\` for a 7-day trend`,
      ],
    },
    false,
  );
}

const INDUSTRY = /^[A-Z][A-Z0-9_]*$/;

function optionalEnum(values: FlagValues, name: string, prefix: string): string | undefined {
  const raw = typeof values[name] === "string" ? (values[name] as string).trim() : undefined;
  if (!raw) return undefined;
  const upper = raw.toUpperCase().replace(/[\s-]+/g, "_");
  const value = upper.startsWith(prefix) ? upper : `${prefix}${upper}`;
  if (!INDUSTRY.test(value)) {
    throw new AxiError(`--${name} must be letters, digits and underscores, got: ${raw}`, "VALIDATION_ERROR");
  }
  return value;
}

async function propertiesCreate(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} properties create`;
  const { values } = parseFlags(args, commandPath, CREATE_FLAGS);
  const account = parseAccountRef(requiredString(values, "account", commandPath), "--account");
  const name = requiredString(values, "name", commandPath);
  const timeZone = optionalString(values, "time-zone");
  const currency = optionalString(values, "currency")?.toUpperCase();
  const industry = optionalEnum(values, "industry", "INDUSTRY_CATEGORY_");
  if (currency && !/^[A-Z]{3}$/.test(currency)) {
    throw new AxiError("--currency must be an ISO 4217 code such as USD", "VALIDATION_ERROR");
  }
  const preview = `create property "${name}" under account ${account.id}${timeZone ? ` in ${timeZone}` : ""}`;
  requireMutation(ctx, values, commandPath, preview);

  const body: Record<string, unknown> = { parent: account.name, displayName: name };
  if (timeZone) body["timeZone"] = timeZone;
  if (currency) body["currencyCode"] = currency;
  if (industry) body["industryCategory"] = industry;
  const payload = await ctx.client.request("POST", "admin", "v1beta", "properties", { body, commandPath });
  const id = asString(payload?.["name"])?.replace(/^properties\//, "");
  return renderResult(
    {
      created: compact({ id, name, account: account.id, time_zone: timeZone, currency, industry }),
      help: [
        id ? `Run \`${BIN} data-streams list ${id}\` to add a data stream and get the measurement id` : "Run `google-analytics-axi accounts` to find the new property",
        "In the Google Analytics UI: Admin > Data streams > Add stream",
      ],
    },
    values["json"] === true,
  );
}

function optionalString(values: FlagValues, name: string): string | undefined {
  const raw = typeof values[name] === "string" ? (values[name] as string).trim() : undefined;
  return raw && raw.length > 0 ? raw : undefined;
}

async function propertiesUpdate(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} properties update`;
  const { values, positionals } = parseFlags(args, commandPath, UPDATE_FLAGS);
  const ref = resolveProperty(optionalPositional(positionals, 0), ctx.config.defaultProperty, commandPath);
  forbidExtraPositionals(positionals, 1, commandPath);
  const body: Record<string, unknown> = {};
  const displayName = optionalString(values, "display-name");
  const timeZone = optionalString(values, "time-zone");
  const currency = optionalString(values, "currency")?.toUpperCase();
  const industry = optionalEnum(values, "industry", "INDUSTRY_CATEGORY_");
  if (displayName) body["displayName"] = displayName;
  if (timeZone) body["timeZone"] = timeZone;
  if (currency) {
    if (!/^[A-Z]{3}$/.test(currency)) throw new AxiError("--currency must be an ISO 4217 code such as USD", "VALIDATION_ERROR");
    body["currencyCode"] = currency;
  }
  if (industry) body["industryCategory"] = industry;
  if (Object.keys(body).length === 0) {
    throw new AxiError("properties update needs at least one of --display-name, --time-zone, --currency, --industry", "VALIDATION_ERROR", [
      `Example: properties update ${ref.id} --display-name "Main site" --confirm`,
    ]);
  }
  requireMutation(ctx, values, commandPath, `update property ${ref.id} with ${JSON.stringify(body)}`);

  const updateMask = Object.keys(body).map((key) => {
    switch (key) {
      case "displayName":
        return "display_name";
      case "timeZone":
        return "time_zone";
      case "currencyCode":
        return "currency_code";
      case "industryCategory":
        return "industry_category";
      default:
        return key;
    }
  });
  await ctx.client.request("PATCH", "admin", "v1beta", ref.name, { query: { updateMask: updateMask.join(",") }, body, commandPath });
  return renderResult({ updated: compact({ id: ref.id, ...body }), help: [`Run \`${BIN} properties get ${ref.id}\` to verify`] }, values["json"] === true);
}

async function propertiesDelete(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} properties delete`;
  const { values, positionals } = parseFlags(args, commandPath, DELETE_FLAGS);
  const ref = resolveProperty(optionalPositional(positionals, 0), ctx.config.defaultProperty, commandPath);
  forbidExtraPositionals(positionals, 1, commandPath);
  requireMutation(ctx, values, commandPath, `soft-delete property ${ref.id} (moved to trash for 35 days, then permanently deleted)`);
  await ctx.client.request("DELETE", "admin", "v1beta", ref.name, { commandPath });
  return renderResult(
    { deleted: { id: ref.id, note: "soft-deleted; restore from Admin > Trash within 35 days" }, help: [`Run \`${BIN} accounts properties <account>\` to confirm`] },
    values["json"] === true,
  );
}

