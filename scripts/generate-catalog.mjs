#!/usr/bin/env node
/**
 * Generates the API catalog from Google's discovery documents.
 *
 *   node scripts/generate-catalog.mjs                 fetch live docs, write src/api/catalog.ts + docs/API-COVERAGE.md
 *   node scripts/generate-catalog.mjs --from-dir DIR  read <api>-<version>.JSON files instead of fetching
 *   node scripts/generate-catalog.mjs --check         offline: rebuild the coverage doc from dist/ and fail on drift
 *
 * The catalog is the single source of truth for `resources`, the `api`
 * escape hatch help, and the coverage doc. Never hand-edit the outputs.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CATALOG_TS = join(root, "src/api/catalog.ts");
const COVERAGE_MD = join(root, "docs/API-COVERAGE.md");

const SURFACES = [
  { api: "admin", version: "v1beta", url: "https://analyticsadmin.googleapis.com/$discovery/rest?version=v1beta", file: "admin-v1beta.json" },
  { api: "admin", version: "v1alpha", url: "https://analyticsadmin.googleapis.com/$discovery/rest?version=v1alpha", file: "admin-v1alpha.json" },
  { api: "data", version: "v1beta", url: "https://analyticsdata.googleapis.com/$discovery/rest?version=v1beta", file: "data-v1beta.json" },
  { api: "data", version: "v1alpha", url: "https://analyticsdata.googleapis.com/$discovery/rest?version=v1alpha", file: "data-v1alpha.json" },
];

/**
 * Methods with a first-class command. Everything else is reached through
 * `api <method> <api>/<version>/<path>` as documented in the coverage doc.
 * Keep in sync with src/commands/* and skills/google-analytics-axi/SKILL.md.
 *
 * Ids exist in both API versions. A bare id applies to v1beta (the version
 * the command calls); suffix `@v1alpha` for methods that only exist, or are
 * only curated, in v1alpha.
 */
export const CURATED = {
  "analyticsadmin.accountSummaries.list": "accounts",
  "analyticsadmin.accounts.get": "accounts get <account>",
  "analyticsadmin.properties.list": "properties list [--account <account>]",
  "analyticsadmin.properties.get": "properties get <property>",
  "analyticsadmin.properties.create": "properties create --account <account> --name <name>",
  "analyticsadmin.properties.patch": "properties update <property> ...",
  "analyticsadmin.properties.delete": "properties delete <property>",
  "analyticsadmin.properties.keyEvents.list": "key-events list <property>",
  "analyticsadmin.properties.keyEvents.get": "key-events get <property> <id>",
  "analyticsadmin.properties.keyEvents.create": "key-events create <property> --event <name>",
  "analyticsadmin.properties.keyEvents.patch": "key-events update <property> <id> ...",
  "analyticsadmin.properties.keyEvents.delete": "key-events delete <property> <id>",
  "analyticsadmin.properties.customDimensions.list": "custom-dimensions list <property>",
  "analyticsadmin.properties.customDimensions.get": "custom-dimensions get <property> <id>",
  "analyticsadmin.properties.customDimensions.create": "custom-dimensions create <property> --parameter <name> ...",
  "analyticsadmin.properties.customDimensions.patch": "custom-dimensions update <property> <id> ...",
  "analyticsadmin.properties.customDimensions.archive": "custom-dimensions archive <property> <id>",
  "analyticsadmin.properties.customMetrics.list": "custom-metrics list <property>",
  "analyticsadmin.properties.customMetrics.get": "custom-metrics get <property> <id>",
  "analyticsadmin.properties.customMetrics.create": "custom-metrics create <property> --parameter <name> ...",
  "analyticsadmin.properties.customMetrics.patch": "custom-metrics update <property> <id> ...",
  "analyticsadmin.properties.customMetrics.archive": "custom-metrics archive <property> <id>",
  "analyticsadmin.properties.reportingDataAnnotations.list@v1alpha": "annotations list <property>",
  "analyticsadmin.properties.reportingDataAnnotations.get@v1alpha": "annotations get <property> <id>",
  "analyticsadmin.properties.reportingDataAnnotations.create@v1alpha": "annotations create <property> --title <title> --start <date> ...",
  "analyticsadmin.properties.reportingDataAnnotations.patch@v1alpha": "annotations update <property> <id> ...",
  "analyticsadmin.properties.reportingDataAnnotations.delete@v1alpha": "annotations delete <property> <id>",
  "analyticsadmin.properties.googleAdsLinks.list": "google-ads-links list <property>",
  "analyticsadmin.properties.googleAdsLinks.create": "google-ads-links create <property> --customer <id> ...",
  "analyticsadmin.properties.googleAdsLinks.patch": "google-ads-links update <property> <id> ...",
  "analyticsadmin.properties.googleAdsLinks.delete": "google-ads-links delete <property> <id>",
  "analyticsadmin.properties.dataStreams.list": "data-streams list <property>",
  "analyticsadmin.properties.dataStreams.get": "data-streams get <property> <stream>",
  "analyticsadmin.properties.dataStreams.measurementProtocolSecrets.list": "data-streams secrets <property> <stream>",
  "analyticsadmin.properties.audiences.list@v1alpha": "audiences list <property>",
  "analyticsadmin.properties.audiences.get@v1alpha": "audiences get <property> <id>",
  "analyticsdata.properties.getMetadata": "metadata <property>",
  "analyticsdata.properties.runReport": "reports run <property> ...",
  "analyticsdata.properties.runReport@v1alpha": "reports conversions <property> ...",
  "analyticsdata.properties.runRealtimeReport": "reports realtime <property> ...",
  "analyticsdata.properties.runPivotReport": "reports pivot <property> ...",
  "analyticsdata.properties.checkCompatibility": "reports compatibility <property> ...",
  "analyticsdata.properties.runFunnelReport@v1alpha": "reports funnel <property> ...",
  "analyticsdata.properties.getPropertyQuotasSnapshot@v1alpha": "reports quota <property>",
};

/** MCP tool -> AXI command(s), for the parity table in the coverage doc. */
export const MCP_PARITY = [
  ["get_account_summaries", "accounts"],
  ["get_property_details", "properties get <property>"],
  ["list_google_ads_links", "google-ads-links list <property>"],
  ["list_property_annotations", "annotations list <property>"],
  ["create_property_annotation", "annotations create <property> --title <t> --start <date> [--end <date>] [--color <c>] [--description <d>] --confirm"],
  ["list_key_events", "key-events list <property>"],
  ["create_custom_dimension", "custom-dimensions create <property> --parameter <name> [--scope EVENT|USER|ITEM] [--display-name <n>] [--description <d>] [--no-ads-personalization] --confirm"],
  ["create_key_event", "key-events create <property> --event <name> [--counting ONCE_PER_EVENT|ONCE_PER_SESSION] [--value <n> --currency <c>] --confirm"],
  ["run_report", "reports run <property> --dimensions <a,b> --metrics <x,y> [--date-range <spec>] [--where <expr>] [--order-by <f>] [--limit n] [--offset n] [--currency c] [--quota]"],
  ["run_funnel_report", "reports funnel <property> --step <event>[--steps <json>] [--date-range <spec>] [--breakdown <dim>] [--next-action <dim>] [--segments <json>]"],
  ["run_conversions_report", "reports conversions <property> --dimensions <a,b> --metrics <x,y> [--attribution DATA_DRIVEN|LAST_CLICK] [--conversion-actions <a,b>] [--date-range <spec>]"],
  ["get_custom_dimensions_and_metrics", "metadata <property> (custom only by default; --all for every field)"],
  ["run_realtime_report", "reports realtime <property> --dimensions <a,b> --metrics <x,y> [--minutes n | --minute-ranges <json>] [--where <expr>] [--limit n]"],
];

export function curatedFor(entry) {
  return CURATED[`${entry.id}@${entry.version}`] ?? (entry.version === "v1beta" ? CURATED[entry.id] : undefined);
}

function firstSentence(text) {
  const flat = String(text ?? "").replace(/\s+/g, " ").replace(/<[^>]+>/g, "").trim();
  const cut = flat.indexOf(". ");
  const sentence = cut > 0 ? flat.slice(0, cut + 1) : flat;
  return sentence.length > 180 ? `${sentence.slice(0, 177).trimEnd()}...` : sentence;
}

function shortScope(scope) {
  return scope.replace("https://www.googleapis.com/auth/", "");
}

function extract(doc, api, version) {
  const schemas = doc.schemas ?? {};
  const out = [];
  const walk = (resource, name) => {
    for (const [methodName, method] of Object.entries(resource.methods ?? {})) {
      const requestRef = method.request?.$ref;
      const responseRef = method.response?.$ref;
      const requestSchema = requestRef ? schemas[requestRef] : undefined;
      const parameters = Object.entries(method.parameters ?? {})
        .filter(([name]) => !["key", "access_token", "alt", "prettyPrint", "fields", "upload_protocol", "$.xgafv", "callback", "oauth_token", "uploadType", "pp"].includes(name))
        .map(([pname, param]) => ({ name: pname, location: param.location, ...(param.required ? { required: true } : {}) }));
      const scopes = (method.scopes ?? []).map(shortScope);
      const deprecated = Boolean(method.deprecated);
      const id = method.id ?? `${api}.${name}.${methodName}`;
      out.push({
        id,
        api,
        version,
        resource: name,
        method: methodName,
        httpMethod: method.httpMethod,
        path: `/${method.flatPath ?? method.path}`,
        scopes,
        readOnly: scopes.length > 0 && scopes.every((scope) => scope.endsWith(".readonly")),
        ...(deprecated ? { deprecated: true } : {}),
        ...(requestRef ? { request: requestRef } : {}),
        ...(responseRef ? { response: responseRef } : {}),
        ...(requestSchema?.properties ? { requestFields: Object.keys(requestSchema.properties) } : {}),
        ...(parameters.length > 0 ? { parameters } : {}),
        description: firstSentence(method.description),
        ...(curatedFor({ id, version }) ? { curated: curatedFor({ id, version }) } : {}),
      });
    }
    for (const [childName, child] of Object.entries(resource.resources ?? {})) {
      walk(child, `${name}.${childName}`);
    }
  };
  for (const [name, resource] of Object.entries(doc.resources ?? {})) walk(resource, name);
  return out;
}

async function loadDocs(fromDir) {
  const docs = [];
  for (const surface of SURFACES) {
    let text;
    if (fromDir) {
      const path = join(fromDir, surface.file);
      if (!existsSync(path)) throw new Error(`missing ${path}`);
      text = readFileSync(path, "utf8");
    } else {
      const response = await fetch(surface.url);
      if (!response.ok) throw new Error(`${surface.url} -> HTTP ${response.status}`);
      text = await response.text();
    }
    const doc = JSON.parse(text);
    docs.push({ ...surface, revision: doc.revision ?? "unknown", entries: extract(doc, surface.api, surface.version) });
  }
  return docs;
}

function renderCatalogTs(docs) {
  const entries = docs.flatMap((doc) => doc.entries);
  const lines = [];
  lines.push("/* eslint-disable */");
  lines.push("/**");
  lines.push(" * GENERATED by scripts/generate-catalog.mjs from Google's discovery documents.");
  lines.push(` * Revisions: ${docs.map((doc) => `${doc.api} ${doc.version} (${doc.revision})`).join(", ")}.`);
  lines.push(" * Do not edit by hand; run `npm run catalog:generate`.");
  lines.push(" */");
  lines.push("");
  lines.push("export type CatalogApi = \"admin\" | \"data\";");
  lines.push("export type CatalogVersion = \"v1beta\" | \"v1alpha\";");
  lines.push("");
  lines.push("export interface CatalogParameter {");
  lines.push("  name: string;");
  lines.push("  location: \"path\" | \"query\";");
  lines.push("  required?: boolean;");
  lines.push("}");
  lines.push("");
  lines.push("export interface CatalogEntry {");
  lines.push("  /** e.g. analyticsadmin.properties.keyEvents.list */");
  lines.push("  id: string;");
  lines.push("  api: CatalogApi;");
  lines.push("  version: CatalogVersion;");
  lines.push("  /** e.g. properties.keyEvents */");
  lines.push("  resource: string;");
  lines.push("  /** e.g. list */");
  lines.push("  method: string;");
  lines.push("  httpMethod: string;");
  lines.push("  /** Versioned path with {placeholders}, e.g. /v1beta/properties/{propertiesId}/keyEvents */");
  lines.push("  path: string;");
  lines.push("  /** Short scope names: analytics.readonly, analytics.edit, analytics.manage.users, ... */");
  lines.push("  scopes: string[];");
  lines.push("  /** Every accepted scope is read-only, so GA_READ_ONLY tokens can call it. */");
  lines.push("  readOnly: boolean;");
  lines.push("  deprecated?: boolean;");
  lines.push("  request?: string;");
  lines.push("  response?: string;");
  lines.push("  /** Top-level fields of the request message (the JSON body you send). */");
  lines.push("  requestFields?: string[];");
  lines.push("  parameters?: CatalogParameter[];");
  lines.push("  description: string;");
  lines.push("  /** First-class command when one exists (template with <placeholders>). */");
  lines.push("  curated?: string;");
  lines.push("}");
  lines.push("");
  lines.push(`export const CATALOG_REVISIONS: Record<string, string> = ${JSON.stringify(Object.fromEntries(docs.map((doc) => [`${doc.api}/${doc.version}`, doc.revision])))};`);
  lines.push("");
  lines.push(`export const CATALOG: CatalogEntry[] = [`);
  for (const entry of entries) lines.push(`  ${JSON.stringify(entry)},`);
  lines.push("];");
  lines.push("");
  return `${lines.join("\n")}`;
}

function apiCommand(entry) {
  const placeholders = (entry.path.match(/\{[a-zA-Z]+\}/g) ?? []).map((token) => token.slice(1, -1));
  let path = entry.path.slice(1); // drop the leading slash: v1beta/...
  for (const name of placeholders) path = path.replace(`{${name}}`, `<${name}>`);
  return `api ${entry.httpMethod.toLowerCase()} ${entry.api}/${path}`;
}

function renderCoverage(docs) {
  const entries = docs.flatMap((doc) => doc.entries);
  const curated = entries.filter((entry) => entry.curated).length;
  const out = [];
  out.push("# API coverage");
  out.push("");
  out.push("GENERATED by `scripts/generate-catalog.mjs` - do not edit by hand.");
  out.push("");
  out.push("Every method of the Google Analytics Admin API and Data API, in both API");
  out.push("versions this CLI ships, with the `google-analytics-axi` command that calls it.");
  out.push(`Methods without a first-class command are one \`api\` call away. Revisions:`);
  out.push(`${docs.map((doc) => `${doc.api} ${doc.version} (${doc.revision})`).join(", ")}.`);
  out.push("");
  out.push("| Surface | Methods | With a first-class command |");
  out.push("| --- | ---: | ---: |");
  for (const doc of docs) {
    out.push(`| ${doc.api} ${doc.version} | ${doc.entries.length} | ${doc.entries.filter((entry) => entry.curated).length} |`);
  }
  out.push(`| **total** | **${entries.length}** | **${curated}** |`);
  out.push("");
  out.push("## Reading this document");
  out.push("");
  out.push("- **Scope** is the short OAuth scope name. `analytics.readonly` alone is enough for");
  out.push("  every read; writes need `analytics.edit`; `accessBindings` need");
  out.push("  `analytics.manage.users` (set `GA_SCOPES` and re-authenticate); `properties.chat`");
  out.push("  needs `analytics.chatbot.read`.");
  out.push("- `<placeholder>` segments are path parameters. Property ids may be bare numbers.");
  out.push("- Every `api post|patch|delete` needs `--confirm`; `api get` is read-only.");
  out.push("- Deprecated methods are marked and have no first-class command.");
  out.push("- Discoverable offline: `google-analytics-axi resources`, `resources <name>`,");
  out.push("  `resources --method <id>`.");
  out.push("");
  out.push("## google-analytics-mcp parity");
  out.push("");
  out.push("This CLI is a port of [google-analytics-mcp](https://github.com/googleanalytics/google-analytics-mcp).");
  out.push("Every MCP tool maps to a command:");
  out.push("");
  out.push("| MCP tool | AXI command |");
  out.push("| --- | --- |");
  for (const [tool, command] of MCP_PARITY) out.push(`| \`${tool}\` | \`google-analytics-axi ${command}\` |`);
  out.push("");
  out.push("Authentication parity, scopes, token caching and the `--allow-write` equivalent");
  out.push("(`--confirm` + `GA_READ_ONLY`) are covered in [authentication.md](authentication.md).");
  out.push("");

  for (const doc of docs) {
    out.push(`## ${doc.api} ${doc.version}`);
    out.push("");
    out.push(`Base: \`https://${doc.api === "admin" ? "analyticsadmin" : "analyticsdata"}.googleapis.com/${doc.version}\`. ${doc.entries.length} methods.`);
    out.push("");
    const byResource = new Map();
    for (const entry of doc.entries) {
      if (!byResource.has(entry.resource)) byResource.set(entry.resource, []);
      byResource.get(entry.resource).push(entry);
    }
    for (const [resource, list] of byResource) {
      out.push(`### \`${resource}\``);
      out.push("");
      out.push("| Method | HTTP & path | Scope | Command |");
      out.push("| --- | --- | --- | --- |");
      for (const entry of list) {
        const scopes = entry.scopes.join(", ");
        const command = entry.curated ? `\`google-analytics-axi ${entry.curated}\`` : `\`google-analytics-axi ${apiCommand(entry)}\``;
        const name = entry.deprecated ? `~~${entry.method}~~ (deprecated)` : entry.method;
        out.push(`| ${name} | \`${entry.httpMethod} ${entry.path}\` | ${scopes} | ${command} |`);
      }
      out.push("");
    }
  }
  out.push("## Request shapes");
  out.push("");
  out.push("For methods reached through `api`, the JSON body is the request message listed");
  out.push("below; `resources <resource>` prints the same fields offline.");
  out.push("");
  out.push("| Method | Request body fields |");
  out.push("| --- | --- |");
  for (const entry of entries.filter((item) => item.requestFields && !item.curated)) {
    out.push(`| \`${entry.id}\` | ${entry.requestFields.join(", ")} |`);
  }
  out.push("");
  return `${out.join("\n")}`;
}

function normalizeDoc(text) {
  return text.replace(/\r\n/g, "\n").trimEnd();
}

async function main() {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const fromIndex = args.indexOf("--from-dir");
  const fromDir = fromIndex >= 0 ? args[fromIndex + 1] : undefined;

  if (check) {
    const distCatalog = join(root, "dist/api/catalog.js");
    if (!existsSync(distCatalog)) {
      console.error("dist/api/catalog.js is missing - run `npm run build` first");
      process.exit(1);
    }
    const { CATALOG, CATALOG_REVISIONS } = await import(pathToFileURL(distCatalog).href);
    const docs = Object.entries(CATALOG_REVISIONS).map(([key, revision]) => {
      const [api, version] = key.split("/");
      return { api, version, revision, entries: CATALOG.filter((entry) => entry.api === api && entry.version === version) };
    });
    for (const entry of CATALOG) {
      for (const field of ["id", "api", "version", "resource", "method", "httpMethod", "path", "scopes", "description"]) {
        if (entry[field] === undefined) {
          console.error(`catalog entry ${entry.id ?? "?"} is missing ${field}`);
          process.exit(1);
        }
      }
    }
    const expected = `${renderCoverage(docs)}\n`;
    const current = existsSync(COVERAGE_MD) ? readFileSync(COVERAGE_MD, "utf8") : "";
    if (normalizeDoc(current) !== normalizeDoc(expected)) {
      console.error("docs/API-COVERAGE.md is out of date with src/api/catalog.ts - run `npm run catalog:generate` and commit both");
      process.exit(1);
    }
    const missing = Object.keys(CURATED).filter((key) => {
      const [id, version] = key.split("@");
      return !CATALOG.some((entry) => entry.id === id && (version === undefined ? entry.version === "v1beta" : entry.version === version));
    });
    if (missing.length > 0) {
      console.error(`curated mappings reference unknown methods: ${missing.join(", ")}`);
      process.exit(1);
    }
    console.log(`catalog ok: ${CATALOG.length} methods, ${CATALOG.filter((entry) => entry.curated).length} with first-class commands; coverage doc in sync`);
    return;
  }

  const docs = await loadDocs(fromDir);
  const total = docs.reduce((sum, doc) => sum + doc.entries.length, 0);
  const unknownCurated = Object.keys(CURATED).filter((key) => {
    const [id, version] = key.split("@");
    return !docs.some((doc) => doc.entries.some((entry) => entry.id === id && (version === undefined ? entry.version === "v1beta" : entry.version === version)));
  });
  if (unknownCurated.length > 0) {
    throw new Error(`CURATED maps methods that no longer exist upstream: ${unknownCurated.join(", ")}`);
  }
  mkdirSync(dirname(CATALOG_TS), { recursive: true });
  mkdirSync(dirname(COVERAGE_MD), { recursive: true });
  writeFileSync(CATALOG_TS, `${renderCatalogTs(docs)}\n`);
  writeFileSync(COVERAGE_MD, renderCoverage(docs));
  console.log(`wrote src/api/catalog.ts (${total} methods) and docs/API-COVERAGE.md from ${fromDir ? fromDir : "live discovery documents"}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
