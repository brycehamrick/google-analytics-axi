import { AxiError } from "axi-sdk-js";
import type { AxiRenderable } from "../lib/output.js";
import { renderResult, stableRows } from "../lib/output.js";
import { commonFlags, forbidExtraPositionals, optionalInt, parseFlags } from "../lib/args.js";
import { asRecord, asRecordArray, asString, compact } from "../lib/coerce.js";
import { requireAuth } from "../lib/auth.js";
import type { CommandContext } from "../context.js";
import { BIN, idArg, propertyArg, unknownSubcommand, validateFields, viewOptions } from "./shared.js";

export const DATA_STREAMS_HELP = `${BIN} data-streams - web and app data streams (measurement ids, Firebase apps)

subcommands (read):
  data-streams list <property>                 id, display name, type, measurement id
  data-streams get <property> <stream>         full stream: default uri, Firebase app id, created/updated
  data-streams secrets <property> <stream>     Measurement Protocol secret names (secret values are redacted)

flags:
  --fields <a,b>      add columns: default_uri, firebase_app_id, created, updated
  --json              raw API response

examples:
  ${BIN} data-streams list 123456789
  ${BIN} data-streams get 123456789 5
  ${BIN} data-streams secrets 123456789 5`;

const FIELDS = ["default_uri", "firebase_app_id", "created", "updated"] as const;
const LIST_FLAGS = commonFlags({ fields: { type: "string" }, limit: { type: "string" }, all: { type: "boolean" } });
const GET_FLAGS = commonFlags();
const SECRETS_FLAGS = commonFlags();

const PATH = "dataStreams";
const idOf = (record: Record<string, unknown>): string => asString(record["name"])?.split("/").pop() ?? "";

function details(record: Record<string, unknown>): { type: string | null; measurementId: string | null; appId: string | null; firebaseAppId: string | null; defaultUri: string | null } {
  const web = asRecord(record["webStreamData"]);
  const android = asRecord(record["androidAppStreamData"]);
  const ios = asRecord(record["iosAppStreamData"]);
  const rawType = asString(record["type"]) ?? "";
  const type = rawType === "WEB_DATA_STREAM" ? "web" : rawType === "ANDROID_APP_DATA_STREAM" ? "android" : rawType === "IOS_APP_DATA_STREAM" ? "ios" : rawType.toLowerCase() || null;
  return {
    type,
    measurementId: asString(web?.["measurementId"]) ?? null,
    appId: asString(android?.["appId"]) ?? asString(ios?.["appId"]) ?? null,
    firebaseAppId: asString(web?.["firebaseAppId"]) ?? asString(android?.["firebaseAppId"]) ?? asString(ios?.["firebaseAppId"]) ?? null,
    defaultUri: asString(web?.["defaultUri"]) ?? null,
  };
}

function row(record: Record<string, unknown>, fields: readonly string[], commandPath: string): Record<string, unknown> {
  const d = details(record);
  const out: Record<string, unknown> = {
    id: idOf(record),
    display_name: asString(record["displayName"]) ?? null,
    type: d.type,
    measurement_id: d.measurementId,
    app_id: d.appId,
  };
  for (const name of fields) {
    switch (name) {
      case "default_uri":
        out["default_uri"] = d.defaultUri;
        break;
      case "firebase_app_id":
        out["firebase_app_id"] = d.firebaseAppId;
        break;
      case "created":
        out["created"] = asString(record["createTime"]) ?? null;
        break;
      case "updated":
        out["updated"] = asString(record["updateTime"]) ?? null;
        break;
      default:
        throw new AxiError(`--fields: unknown field ${name}`, "VALIDATION_ERROR", [`${commandPath} --fields accepts: ${FIELDS.join(", ")}`]);
    }
  }
  return out;
}

export async function dataStreamsCommand(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "list":
      return list(rest, ctx);
    case "get":
      return get(rest, ctx);
    case "secrets":
      return secrets(rest, ctx);
    case undefined:
    case "--help":
    case "help":
      return { help_text: DATA_STREAMS_HELP };
    default:
      unknownSubcommand("data-streams", sub, ["list", "get", "secrets"]);
  }
}

async function list(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} data-streams list`;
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
  const payload = await ctx.client.request("GET", "admin", "v1beta", `${ref.name}/${PATH}`, { query: { pageSize: limit, pageToken }, commandPath });
    records.push(...asRecordArray(payload?.[PATH]));
    pageToken = asString(payload?.["nextPageToken"]);
    pages += 1;
  } while (all && pageToken && pages < 50);
  if (view.json) return renderResult({ [PATH]: records, ...(pageToken ? { nextPageToken: pageToken } : {}) }, true);

  const out: Record<string, unknown> = { property: ref.id, count: records.length };
  if (records.length === 0) {
    out["result"] = "0 data streams";
    out["help"] = ["Add a stream in the Google Analytics UI (Admin > Data streams > Add stream), or:", `Run \`${BIN} api post admin/v1beta/properties/${ref.id}/dataStreams --body '{"type":"WEB_DATA_STREAM","displayName":"Web","webStreamData":{"defaultUri":"https://example.com"}}' --confirm`];
    return renderResult(out, false);
  }
  out["data_streams"] = stableRows(records.map((record) => row(record, view.fields, commandPath)));
  const web = records.find((record) => details(record).measurementId);
  out["help"] = [
    `Run \`${BIN} data-streams get ${ref.id} ${idOf(records[0]!)}\` for one stream`,
    web ? `Measurement Protocol: \`${BIN} data-streams secrets ${ref.id} ${idOf(web)}\` then \`api post ...\`` : `Run \`${BIN} data-streams secrets ${ref.id} ${idOf(records[0]!)}\` for Measurement Protocol secret names`,
  ];
  return renderResult(out, false);
}

async function get(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} data-streams get`;
  const { values, positionals } = parseFlags(args, commandPath, GET_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "stream", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <stream>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);
  requireAuth(ctx, commandPath);
  const payload = await ctx.client.request("GET", "admin", "v1beta", `${ref.name}/${PATH}/${encodeURIComponent(id)}`, { commandPath });
  if (values["json"] === true) return renderResult(payload ?? {}, true);
  const record = payload ?? {};
  return renderResult(
    {
      data_stream: compact({
        ...row(record, ["default_uri", "firebase_app_id", "created", "updated"], commandPath),
        name: asString(record["name"]) ?? null,
      }),
      help: [
        `Run \`${BIN} data-streams secrets ${ref.id} ${id}\` for Measurement Protocol secret names`,
        `Run \`${BIN} api get admin/v1alpha/properties/${ref.id}/dataStreams/${id}/enhancedMeasurementSettings\` for enhanced measurement`,
      ],
    },
    false,
  );
}

async function secrets(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} data-streams secrets`;
  const { values, positionals } = parseFlags(args, commandPath, SECRETS_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "stream", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <stream>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);
  requireAuth(ctx, commandPath);
  const payload = await ctx.client.request("GET", "admin", "v1beta", `${ref.name}/${PATH}/${encodeURIComponent(id)}/measurementProtocolSecrets`, { commandPath });
  const records = asRecordArray(payload?.["measurementProtocolSecrets"]);
  // Secret values never reach stdout: agents only need the names to know what exists.
  const rows = records.map((record) => ({ id: idOf(record), display_name: asString(record["displayName"]) ?? null, secret: "(redacted)" }));
  if (values["json"] === true) {
    // Redact before rendering so --json never leaks secretValue either.
    const safe = records.map((record) => ({ ...record, secretValue: record["secretValue"] ? "(redacted)" : record["secretValue"] }));
    return renderResult({ measurementProtocolSecrets: safe }, true);
  }
  const out: Record<string, unknown> = { property: ref.id, stream: id, count: rows.length };
  if (rows.length === 0) {
    out["result"] = "0 Measurement Protocol secrets";
    out["help"] = [`Create one: \`${BIN} api post admin/v1beta/properties/${ref.id}/dataStreams/${id}/measurementProtocolSecrets --body '{"displayName":"cli"}' --confirm\` (the response holds the value once)`];
    return renderResult(out, false);
  }
  out["secrets"] = stableRows(rows);
  out["help"] = ["Secret values are redacted by design; create a new secret with `api post` and read the value from that one response"];
  return renderResult(out, false);
}
