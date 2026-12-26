import { AxiError } from "axi-sdk-js";
import type { AxiRenderable } from "../lib/output.js";
import { renderResult, stableRows } from "../lib/output.js";
import { commonFlags, forbidExtraPositionals, optionalInt, parseFlags } from "../lib/args.js";
import { asRecord, asRecordArray, asString, compact } from "../lib/coerce.js";
import { snippet } from "../lib/truncate.js";
import { requireAuth } from "../lib/auth.js";
import type { CommandContext } from "../context.js";
import { BIN, idArg, propertyArg, unknownSubcommand, validateFields, viewOptions } from "./shared.js";

export const AUDIENCES_HELP = `${BIN} audiences - audiences defined on a property (Admin API v1alpha)

subcommands (read):
  audiences list <property>            display name, description, membership duration, event trigger
  audiences get <property> <id>        one audience with its filter clause count

flags:
  --fields <a,b>      add columns: name, created, ads_personalization, exclusion_duration
  --json              raw API response

examples:
  ${BIN} audiences list 123456789
  ${BIN} audiences get 123456789 4`;

const FIELDS = ["name", "created", "ads_personalization", "exclusion_duration"] as const;
const LIST_FLAGS = commonFlags({ fields: { type: "string" }, limit: { type: "string" }, all: { type: "boolean" } });
const GET_FLAGS = commonFlags();

const VERSION = "v1alpha";
const PATH = "audiences";
const idOf = (record: Record<string, unknown>): string => asString(record["name"])?.split("/").pop() ?? "";

function triggerName(record: Record<string, unknown>): string | null {
  const trigger = asRecord(record["eventTrigger"]);
  const name = asString(trigger?.["eventName"]);
  return name ?? null;
}

function row(record: Record<string, unknown>, fields: readonly string[], commandPath: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: idOf(record),
    display_name: asString(record["displayName"]) ?? null,
    description: snippet(asString(record["description"]), 60) ?? null,
    membership_days: record["membershipDurationDays"] ?? null,
    event_trigger: triggerName(record),
  };
  for (const name of fields) {
    switch (name) {
      case "name":
        out["name"] = asString(record["name"]) ?? null;
        break;
      case "created":
        out["created"] = asString(record["createTime"]) ?? null;
        break;
      case "ads_personalization":
        out["ads_personalization"] = record["adsPersonalizationEnabled"] === true;
        break;
      case "exclusion_duration":
        out["exclusion_duration"] = (asString(record["exclusionDurationMode"]) ?? "").replace(/^AUDIENCE_EXCLUSION_DURATION_MODE_/, "").toLowerCase() || null;
        break;
      default:
        throw new AxiError(`--fields: unknown field ${name}`, "VALIDATION_ERROR", [`${commandPath} --fields accepts: ${FIELDS.join(", ")}`]);
    }
  }
  return out;
}

export async function audiencesCommand(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "list":
      return list(rest, ctx);
    case "get":
      return get(rest, ctx);
    case undefined:
    case "--help":
    case "help":
      return { help_text: AUDIENCES_HELP };
    default:
      unknownSubcommand("audiences", sub, ["list", "get"]);
  }
}

async function list(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} audiences list`;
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
  const payload = await ctx.client.request("GET", "admin", VERSION, `${ref.name}/${PATH}`, { query: { pageSize: limit, pageToken }, commandPath });
    records.push(...asRecordArray(payload?.[PATH]));
    pageToken = asString(payload?.["nextPageToken"]);
    pages += 1;
  } while (all && pageToken && pages < 50);
  if (view.json) return renderResult({ [PATH]: records, ...(pageToken ? { nextPageToken: pageToken } : {}) }, true);

  const out: Record<string, unknown> = { property: ref.id, count: records.length };
  if (records.length === 0) {
    out["result"] = "0 audiences";
    out["help"] = ["Create audiences in the Google Analytics UI (Admin > Audiences), or:", `Run \`${BIN} resources audiences\` for the create request shape`];
    return renderResult(out, false);
  }
  out["audiences"] = stableRows(records.map((record) => row(record, view.fields, commandPath)));
  out["help"] = [
    `Run \`${BIN} audiences get ${ref.id} ${idOf(records[0]!)}\` for one`,
    `Report on membership: \`${BIN} reports run ${ref.id} --dimensions audienceName --metrics totalUsers\``,
    ...(pageToken ? ["More pages exist: rerun with --all"] : []),
  ];
  return renderResult(out, false);
}

async function get(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} audiences get`;
  const { values, positionals } = parseFlags(args, commandPath, GET_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "id", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <id>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);
  requireAuth(ctx, commandPath);
  const payload = await ctx.client.request("GET", "admin", VERSION, `${ref.name}/${PATH}/${encodeURIComponent(id)}`, { commandPath });
  if (values["json"] === true) return renderResult(payload ?? {}, true);
  const record = payload ?? {};
  const clauses = asRecordArray(record["filterClauses"]);
  return renderResult(
    {
      audience: compact({
        ...row(record, ["name", "created", "ads_personalization", "exclusion_duration"], commandPath),
        description: asString(record["description"]) ?? null,
        filter_clauses: clauses.length,
      }),
      help: [
        `Run \`${BIN} api get admin/v1alpha/properties/${ref.id}/audiences/${id} --json\` for the full filter clauses`,
        `Run \`${BIN} reports run ${ref.id} --dimensions audienceName --metrics totalUsers\` for membership`,
      ],
    },
    false,
  );
}
