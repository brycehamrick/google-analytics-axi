import { AxiError } from "axi-sdk-js";
import { renderResult, stableRows } from "../lib/output.js";
import { commonFlags, forbidExtraPositionals, parseFlags, requirePositional } from "../lib/args.js";
import { asRecord, asRecordArray, asString, compact } from "../lib/coerce.js";
import { requireAuth } from "../lib/auth.js";
import { parseAccountRef, resourceIdFromName } from "../lib/property.js";
import { BIN, unknownSubcommand, viewOptions } from "./shared.js";
export const ACCOUNTS_HELP = `${BIN} accounts - Google Analytics accounts and their properties

subcommands (read):
  accounts                        account summaries: every account with its properties
  accounts get <account>          one account: display name, region, deleted state
  accounts properties <account>   only the properties under one account

flags:
  --fields <a,b>      add columns. accounts: name, region, created, properties.
                      properties: type, industry, time_zone, currency
  --json              raw API response

examples:
  ${BIN} accounts
  ${BIN} accounts properties 123456
  ${BIN} accounts get 123456`;
const LIST_FLAGS = commonFlags({ fields: { type: "string" } });
const GET_FLAGS = commonFlags();
const ACCOUNT_FIELDS = ["name", "region", "created", "properties"];
const PROPERTY_FIELDS = ["type", "industry", "time_zone", "currency"];
function accountRows(payload) {
    return asRecordArray(payload?.["accountSummaries"]).map((summary) => {
        const account = asRecord(summary["account"]) ?? {};
        return {
            summary,
            propertySummaries: asRecordArray(summary["propertySummaries"]),
            id: resourceIdFromName(asString(summary["name"])) ?? resourceIdFromName(asString(account["name"])) ?? "",
            displayName: asString(summary["displayName"]) ?? "",
        };
    });
}
function propertyId(summary) {
    return resourceIdFromName(asString(summary["property"])) ?? "";
}
function checkFields(fields, allowed, commandPath) {
    const unknown = fields.filter((name) => !allowed.includes(name));
    if (unknown.length > 0) {
        throw new AxiError(`--fields: unknown field ${unknown.join(", ")}`, "VALIDATION_ERROR", [
            `${commandPath} --fields accepts: ${allowed.join(", ")}`,
        ]);
    }
}
function accountOut(row, fields) {
    const account = asRecord(row.summary["account"]) ?? {};
    const out = { id: row.id, display_name: row.displayName, property_count: row.propertySummaries.length };
    for (const name of fields) {
        switch (name) {
            case "properties":
                out["properties"] = stableRows(row.propertySummaries.map((property) => ({ id: propertyId(property), name: asString(property["displayName"]) ?? null })));
                break;
            case "region":
                out["region"] = asString(account["regionCode"]) ?? null;
                break;
            case "created":
                out["created"] = asString(account["createTime"]) ?? null;
                break;
            case "name":
                out["name"] = asString(row.summary["name"]) ?? null;
                break;
        }
    }
    return out;
}
const PROPERTY_EXTRA_PATHS = {
    type: "propertyType",
    industry: "industryCategory",
    time_zone: "timeZone",
    currency: "currencyCode",
};
function propertyOut(summary, fields) {
    const out = { id: propertyId(summary), display_name: asString(summary["displayName"]) ?? null };
    for (const name of fields)
        out[name] = asString(summary[PROPERTY_EXTRA_PATHS[name]]) ?? null;
    return out;
}
export async function accountsCommand(args, ctx) {
    const sub = args[0];
    const rest = args.slice(1);
    switch (sub) {
        case "get":
            return accountsGet(rest, ctx);
        case "properties":
            return accountsProperties(rest, ctx);
        case "--help":
        case "help":
            return { help_text: ACCOUNTS_HELP };
        case undefined:
        case "list":
            return accountsList(rest, ctx);
        default:
            if (sub.startsWith("-"))
                return accountsList(args, ctx); // flags-first: accounts --json
            unknownSubcommand("accounts", sub, ["list", "get", "properties"]);
    }
}
async function fetchSummaries(ctx, commandPath) {
    return ctx.client.request("GET", "admin", "v1beta", "accountSummaries", { query: { pageSize: 200 }, commandPath });
}
async function accountsList(args, ctx) {
    const commandPath = `${BIN} accounts`;
    const { values } = parseFlags(args, commandPath, LIST_FLAGS);
    const view = viewOptions(values);
    checkFields(view.fields, ACCOUNT_FIELDS, commandPath);
    requireAuth(ctx, commandPath);
    const payload = await fetchSummaries(ctx, commandPath);
    if (view.json)
        return renderResult(payload ?? {}, true);
    const rows = accountRows(payload);
    const out = {
        count: rows.length,
        properties: rows.reduce((sum, row) => sum + row.propertySummaries.length, 0),
    };
    if (rows.length === 0) {
        out["result"] = "0 accounts visible to this credential";
        out["help"] = [
            "Add the service account email (or your Google account) as a user on the Google Analytics account (Admin > Account > Account users)",
            "Run `google-analytics-axi auth status` to check which credential is in use",
        ];
        return renderResult(out, false);
    }
    out["accounts"] = stableRows(rows.map((row) => accountOut(row, view.fields)));
    const first = rows[0];
    const firstProperty = first.propertySummaries[0];
    out["help"] = [
        `Run \`${BIN} accounts properties ${first.id}\` for one account's properties`,
        firstProperty
            ? `Run \`${BIN} properties get ${propertyId(firstProperty)}\` for a property's configuration`
            : "Run `google-analytics-axi properties list` for every property",
        ...(firstProperty ? [`Run \`${BIN} reports run ${propertyId(firstProperty)} --dimensions date --metrics sessions,activeUsers\` for a 7-day trend`] : []),
    ];
    return renderResult(out, false);
}
async function accountsProperties(args, ctx) {
    const commandPath = `${BIN} accounts properties`;
    const { values, positionals } = parseFlags(args, commandPath, LIST_FLAGS);
    const account = parseAccountRef(requirePositional(positionals, 0, "account", commandPath), "<account>");
    forbidExtraPositionals(positionals, 1, commandPath);
    const view = viewOptions(values);
    checkFields(view.fields, PROPERTY_FIELDS, commandPath);
    requireAuth(ctx, commandPath);
    const payload = await fetchSummaries(ctx, commandPath);
    const match = accountRows(payload).find((row) => row.id === account.id);
    if (view.json)
        return renderResult({ account: account.name, properties: match?.propertySummaries ?? [] }, true);
    const properties = (match?.propertySummaries ?? []).map((summary) => propertyOut(summary, view.fields));
    const out = { account: account.id, count: properties.length, properties: stableRows(properties) };
    if (!match) {
        out["result"] = `0 properties: account ${account.id} is not visible to this credential`;
        out["help"] = [`Run \`${BIN} accounts\` to list the accounts this credential can see`];
    }
    else {
        out["help"] = properties.slice(0, 2).map((property) => `Run \`${BIN} properties get ${property["id"]}\` for ${String(property["display_name"] ?? "a property")}`);
    }
    return renderResult(out, false);
}
async function accountsGet(args, ctx) {
    const commandPath = `${BIN} accounts get`;
    const { values, positionals } = parseFlags(args, commandPath, GET_FLAGS);
    const account = parseAccountRef(requirePositional(positionals, 0, "account", commandPath), "<account>");
    forbidExtraPositionals(positionals, 1, commandPath);
    requireAuth(ctx, commandPath);
    const payload = await ctx.client.request("GET", "admin", "v1beta", account.name, { commandPath });
    if (values["json"] === true)
        return renderResult(payload ?? {}, true);
    const record = payload ?? {};
    return renderResult({
        account: compact({
            id: account.id,
            display_name: asString(record["displayName"]) ?? null,
            region: asString(record["regionCode"]) ?? null,
            created: asString(record["createTime"]) ?? null,
            updated: asString(record["updateTime"]) ?? null,
            ...(record["deleted"] === true ? { deleted: true } : {}),
        }),
        help: [
            `Run \`${BIN} accounts properties ${account.id}\` for its properties`,
            `Run \`${BIN} api get admin/v1alpha/accounts/${account.id}/accessBindings\` for user access (needs the analytics.manage.users scope)`,
        ],
    }, false);
}
