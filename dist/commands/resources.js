import { AxiError } from "axi-sdk-js";
import { renderResult, stableRows } from "../lib/output.js";
import { commonFlags, optionalPositional, forbidExtraPositionals, parseFlags } from "../lib/args.js";
import { asString } from "../lib/coerce.js";
import { CATALOG, CATALOG_REVISIONS } from "../api/catalog.js";
import { BIN } from "./shared.js";
export const RESOURCES_HELP = `${BIN} resources - every Admin API and Data API method, offline

usage:
  resources                         surfaces and resource groups with method counts
  resources <text>                  resources whose name contains <text>: keyEvents, dataStreams, audiences, ...
  resources --method <id>           one method: HTTP, path, scope, request fields, the command to run
  resources --curated               only methods that have a first-class command

flags:
  --api admin|data                  filter by API (Admin: analyticsadmin.googleapis.com, Data: analyticsdata.googleapis.com)
  --version v1beta|v1alpha          filter by API version
  --json                            the catalog (filtered)

Every method is one \`api\` call away: \`api get|post admin|data/<version>/<path>\`.
docs/API-COVERAGE.md lists the same catalog as a table.

examples:
  ${BIN} resources
  ${BIN} resources keyEvents
  ${BIN} resources dataStreams --api admin --version v1alpha
  ${BIN} resources --method analyticsadmin.properties.audiences.create
  ${BIN} resources --curated --api data`;
const FLAGS = commonFlags({
    api: { type: "string" },
    version: { type: "string" },
    method: { type: "string" },
    curated: { type: "boolean" },
});
function apiCommandFor(entry) {
    if (entry.curated)
        return `${BIN} ${entry.curated}`;
    const path = entry.path.slice(1).replace(/\{([a-zA-Z]+)\}/g, "<$1>");
    return `${BIN} api ${entry.httpMethod.toLowerCase()} ${entry.api}/${path}`;
}
function filterEntries(values) {
    const api = asString(values["api"]);
    const version = asString(values["version"]);
    if (api && api !== "admin" && api !== "data") {
        throw new AxiError("--api must be admin or data", "VALIDATION_ERROR");
    }
    if (version && version !== "v1beta" && version !== "v1alpha") {
        throw new AxiError("--version must be v1beta or v1alpha", "VALIDATION_ERROR");
    }
    return CATALOG.filter((entry) => (!api || entry.api === api) && (!version || entry.version === version) && (values["curated"] !== true || entry.curated !== undefined));
}
export async function resourcesCommand(args) {
    const sub = args[0];
    if (sub === "--help" || sub === "help")
        return { help_text: RESOURCES_HELP };
    const commandPath = `${BIN} resources`;
    const { values, positionals } = parseFlags(args, commandPath, FLAGS);
    const query = optionalPositional(positionals, 0);
    forbidExtraPositionals(positionals, 1, commandPath);
    const entries = filterEntries(values);
    const json = values["json"] === true;
    const methodId = asString(values["method"]);
    if (methodId) {
        const matches = entries.filter((entry) => entry.id === methodId || entry.id.endsWith(methodId));
        if (matches.length === 0) {
            throw new AxiError(`no method matches ${methodId}`, "VALIDATION_ERROR", ["Run `google-analytics-axi resources` and narrow with <text> or --api/--version"]);
        }
        if (json)
            return renderResult(matches.length === 1 ? matches[0] : { methods: matches }, true);
        const entry = matches[0];
        return renderResult({
            method: {
                id: entry.id,
                api: entry.api,
                version: entry.version,
                http_method: entry.httpMethod,
                path: entry.path,
                scopes: entry.scopes,
                read_only: entry.readOnly,
                ...(entry.deprecated ? { deprecated: true } : {}),
                description: entry.description,
                request: entry.request,
                request_fields: entry.requestFields ?? [],
                parameters: (entry.parameters ?? []).map((parameter) => `${parameter.location}${parameter.required ? "!" : ""} ${parameter.name}`),
                ...(matches.length > 1 ? { also_in: matches.slice(1).map((item) => `${item.api}/${item.version}`) } : {}),
            },
            command: apiCommandFor(entry),
            help: [
                `Run \`${apiCommandFor(entry)}\``,
                "request_fields is the JSON body; path parameters are <placeholders>, query parameters go in --query",
            ],
        }, false);
    }
    // Group by resource name (versions merged) for the overview and the name search.
    const groups = new Map();
    for (const entry of entries) {
        const group = groups.get(entry.resource) ?? { methods: 0, versions: new Set(), apis: new Set(), curated: 0 };
        group.methods += 1;
        group.versions.add(entry.version);
        group.apis.add(entry.api);
        if (entry.curated)
            group.curated += 1;
        groups.set(entry.resource, group);
    }
    const needle = query?.toLowerCase();
    const names = [...groups.keys()].filter((name) => !needle || name.toLowerCase().includes(needle)).sort();
    if (needle && names.length === 0) {
        return renderResult({
            result: `0 resources match "${query}"`,
            help: [`Run \`${BIN} resources\` to list every resource`, `Try a shorter fragment: \`${BIN} resources stream\``],
        }, json);
    }
    if (needle && names.length === 1 && values["json"] !== true) {
        const resource = names[0];
        const methods = entries.filter((entry) => entry.resource === resource).sort((a, b) => a.version.localeCompare(b.version) || a.method.localeCompare(b.method));
        return renderResult({
            resource,
            count: methods.length,
            methods: stableRows(methods.map((entry) => ({
                version: entry.version,
                method: entry.deprecated ? `${entry.method} (deprecated)` : entry.method,
                http: entry.httpMethod,
                path: entry.path,
                scope: entry.scopes.join(","),
                command: apiCommandFor(entry),
            }))),
            help: [
                `Run \`${BIN} resources --method ${methods[0].id}\` for request fields`,
                "The command column is the exact invocation: a first-class command where one exists, otherwise an `api` call",
            ],
        }, false);
    }
    if (json) {
        return renderResult({ revisions: CATALOG_REVISIONS, count: entries.length, resources: names, methods: entries }, true);
    }
    const rows = names.map((name) => {
        const group = groups.get(name);
        return { resource: name, methods: group.methods, versions: [...group.versions].sort().join(","), curated: group.curated };
    });
    return renderResult({
        revisions: Object.entries(CATALOG_REVISIONS).map(([key, revision]) => `${key} ${revision}`),
        methods: entries.length,
        resources: rows.length,
        ...(rows.length === 0 ? { result: "0 resources match the filter" } : {}),
        catalog: stableRows(rows),
        help: [
            `Run \`${BIN} resources <name>\` for a resource's methods (e.g. \`${BIN} resources keyEvents\`)`,
            `Run \`${BIN} resources --method <id>\` for one method's request fields`,
            `Run \`${BIN} api get|post admin|data/<version>/<path>\` for anything without a first-class command`,
        ],
    }, false);
}
