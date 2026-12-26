import { AxiError } from "axi-sdk-js";
import type { AxiRenderable } from "../lib/output.js";
import { renderResult, stableRows } from "../lib/output.js";
import { commonFlags, forbidExtraPositionals, mutationFlags, optionalInt, parseFlags } from "../lib/args.js";
import { asRecordArray, asString, compact } from "../lib/coerce.js";
import { requireAuth, requireMutation } from "../lib/auth.js";
import { trimmed } from "../lib/validate.js";
import type { CommandContext } from "../context.js";
import { BIN, idArg, propertyArg, unknownSubcommand, validateFields, viewOptions } from "./shared.js";

export const GOOGLE_ADS_LINKS_HELP = `${BIN} google-ads-links - Google Ads accounts linked to a property

subcommands (read):
  google-ads-links list <property>            customer id, ads personalization, can manage clients
  (alias: ads-links)

subcommands (write, require --confirm):
  google-ads-links create <property> --customer <id> [--no-ads-personalization]
  google-ads-links update <property> <id>     [--no-ads-personalization|--ads-personalization]
  google-ads-links delete <property> <id>

examples:
  ${BIN} google-ads-links list 123456789
  ${BIN} google-ads-links create 123456789 --customer 1234567890 --confirm`;

const FIELDS = ["name", "created", "updated", "creator"] as const;
const LIST_FLAGS = commonFlags({ fields: { type: "string" }, limit: { type: "string" }, all: { type: "boolean" } });
const CREATE_FLAGS = mutationFlags({ customer: { type: "string" }, "no-ads-personalization": { type: "boolean" } });
const UPDATE_FLAGS = mutationFlags({ "no-ads-personalization": { type: "boolean" }, "ads-personalization": { type: "boolean" } });
const DELETE_FLAGS = mutationFlags();

const PATH = "googleAdsLinks";
const idOf = (record: Record<string, unknown>): string => asString(record["name"])?.split("/").pop() ?? "";

function row(record: Record<string, unknown>, fields: readonly string[], commandPath: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: idOf(record),
    customer_id: asString(record["customerId"]) ?? null,
    ads_personalization: record["adsPersonalizationEnabled"] === true,
    can_manage_clients: record["canManageClients"] === true,
  };
  for (const name of fields) {
    switch (name) {
      case "name":
        out["name"] = asString(record["name"]) ?? null;
        break;
      case "created":
        out["created"] = asString(record["createTime"]) ?? null;
        break;
      case "updated":
        out["updated"] = asString(record["updateTime"]) ?? null;
        break;
      case "creator":
        out["creator"] = asString(record["creatorEmailAddress"]) ?? null;
        break;
      default:
        throw new AxiError(`--fields: unknown field ${name}`, "VALIDATION_ERROR", [`${commandPath} --fields accepts: ${FIELDS.join(", ")}`]);
    }
  }
  return out;
}

export async function googleAdsLinksCommand(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "list":
      return list(rest, ctx);
    case "create":
      return create(rest, ctx);
    case "update":
      return update(rest, ctx);
    case "delete":
      return remove(rest, ctx);
    case undefined:
    case "--help":
    case "help":
      return { help_text: GOOGLE_ADS_LINKS_HELP };
    default:
      unknownSubcommand("google-ads-links", sub, ["list", "create", "update", "delete"]);
  }
}

async function list(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} google-ads-links list`;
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
    out["result"] = "0 Google Ads links";
    out["help"] = [`Run \`${BIN} google-ads-links create ${ref.id} --customer <ads-customer-id> --confirm\` to link one`];
    return renderResult(out, false);
  }
  out["google_ads_links"] = stableRows(records.map((record) => row(record, view.fields, commandPath)));
  out["help"] = [
    `Run \`${BIN} reports conversions ${ref.id} --dimensions defaultChannelGroup --metrics advertiserAdCost,advertiserAdClicks\` for ad performance`,
    ...(pageToken ? ["More pages exist: rerun with --all"] : []),
  ];
  return renderResult(out, false);
}

async function create(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} google-ads-links create`;
  const { values, positionals } = parseFlags(args, commandPath, CREATE_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  forbidExtraPositionals(positionals, 1, commandPath);
  const customer = trimmed(values, "customer");
  if (!customer) throw new AxiError("google-ads-links create requires --customer <ads customer id>", "VALIDATION_ERROR", [`Example: google-ads-links create ${ref.id} --customer 1234567890 --confirm`]);
  const customerId = customer.replace(/-/g, "");
  if (!/^\d{9,12}$/.test(customerId)) {
    throw new AxiError("--customer must be a Google Ads customer id (9-12 digits, dashes optional)", "VALIDATION_ERROR");
  }
  const noAds = values["no-ads-personalization"] === true;
  requireMutation(ctx, values, commandPath, `link Google Ads customer ${customerId} to property ${ref.id}${noAds ? " without ads personalization" : ""}`);
  const body: Record<string, unknown> = { customerId, adsPersonalizationEnabled: !noAds };
  const payload = await ctx.client.request("POST", "admin", "v1beta", `${ref.name}/${PATH}`, { body, commandPath });
  return renderResult(
    { created: compact({ id: idOf(payload ?? {}), customer_id: customerId, ads_personalization: !noAds }), help: [`Run \`${BIN} google-ads-links list ${ref.id}\` to verify`] },
    values["json"] === true,
  );
}

async function update(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} google-ads-links update`;
  const { values, positionals } = parseFlags(args, commandPath, UPDATE_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "id", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <id>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);
  const noAds = values["no-ads-personalization"] === true;
  const ads = values["ads-personalization"] === true;
  if (noAds === ads) {
    throw new AxiError("google-ads-links update needs --no-ads-personalization or --ads-personalization", "VALIDATION_ERROR");
  }
  requireMutation(ctx, values, commandPath, `${noAds ? "disable" : "enable"} ads personalization on Google Ads link ${id} (property ${ref.id})`);
  const body = { adsPersonalizationEnabled: ads };
  await ctx.client.request("PATCH", "admin", "v1beta", `${ref.name}/${PATH}/${encodeURIComponent(id)}`, { query: { updateMask: "ads_personalization_enabled" }, body, commandPath });
  return renderResult({ updated: { id, ...body }, help: [`Run \`${BIN} google-ads-links list ${ref.id}\` to verify`] }, values["json"] === true);
}

async function remove(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} google-ads-links delete`;
  const { values, positionals } = parseFlags(args, commandPath, DELETE_FLAGS);
  const ref = propertyArg(positionals, 0, ctx, commandPath);
  const id = idArg(positionals, 1, "id", commandPath);
  if (!id) throw new AxiError(`${commandPath}: missing <id>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
  forbidExtraPositionals(positionals, 2, commandPath);
  requireMutation(ctx, values, commandPath, `unlink Google Ads link ${id} from property ${ref.id}`);
  await ctx.client.request("DELETE", "admin", "v1beta", `${ref.name}/${PATH}/${encodeURIComponent(id)}`, { commandPath });
  return renderResult({ deleted: { id }, help: [`Run \`${BIN} google-ads-links list ${ref.id}\` to confirm`] }, values["json"] === true);
}
