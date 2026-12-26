import { AxiError } from "axi-sdk-js";
import type { AxiRenderable } from "../lib/output.js";
import { renderResult, stableRows } from "../lib/output.js";
import {
  commonFlags,
  forbidExtraPositionals,
  optionalInt,
  optionalPositional,
  parseFlags,
  parseJsonFlag,
  requiredStringList,
  stringList,
  type FlagDefinition,
  type FlagValues,
} from "../lib/args.js";
import { asRecordArray, asString, numericOrString } from "../lib/coerce.js";
import { requireAuth } from "../lib/auth.js";
import { resolveProperty, type ResourceRef } from "../lib/property.js";
import { describeDateRange, parseDateRanges, type DateRange } from "../lib/dates.js";
import { parseWhere, type ParsedFilters } from "../lib/where.js";
import { buildRunRequest, funnelShape, parseCurrencyCode, parseOrderBy, pivotShape, reportHelp, reportSummary, shapeQuota, shapeReportRows } from "../lib/report.js";
import type { CommandContext } from "../context.js";
import { BIN, unknownSubcommand } from "./shared.js";

export const REPORTS_HELP = `${BIN} reports - GA4 Data API reports

subcommands:
  reports run <property>              core report (v1beta runReport)
  reports realtime <property>         last 30 minutes (runRealtimeReport)
  reports pivot <property>            pivot: --rows a,b --columns c,d (runPivotReport)
  reports funnel <property>           funnel steps with completion and drop-off rates (v1alpha)
  reports conversions <property>      ad cost, ROAS and attribution (v1alpha runReport + conversionSpec)
  reports compatibility <property>    will these dimensions and metrics work together?
  reports quota <property>            Data API quota consumption right now
  (\`report\` is an alias of \`reports\`)

flags (run, conversions):
  --dimensions <a,b>        API names from \`metadata\`; e.g. date,country
  --metrics <x,y>           API names; e.g. sessions,activeUsers,totalRevenue
  --date-range <spec>       repeatable: 7d (default), 30d, yesterday, today, YYYY-MM-DD,
                            start..end (either side may be today/yesterday/NdaysAgo), name=spec
  --compare                 add the preceding period as a second range (current vs previous)
  --where <expr>            repeatable filter, ANDed: country=US  eventName=~purchase  eventCount>100
                            medium=[cpc,organic]  pagePath=@empty  pagePath!=@empty  source!=google
  --dimension-filter <json> raw FilterExpression JSON (ANDed with --where)
  --metric-filter <json>    raw FilterExpression JSON (ANDed with --where)
  --order-by <f> [asc|desc] repeatable; default: first metric descending; \`none\` disables
  --limit <n>               rows per page (default 25, max 250000)
  --offset <n>              row offset for paging
  --currency <c>            ISO 4217 code for revenue metrics
  --quota                   include property quota consumption
  --ignore-case             case-insensitive string filters in --where
  --segments <json>         raw Segment[] JSON
  --json                    raw API response

flags (conversions): --attribution DATA_DRIVEN|LAST_CLICK (default DATA_DRIVEN),
                     --conversion-actions <a,b> (default: all)
flags (realtime): --minutes <n> (1-30) or --minute-ranges <json>; no --date-range
flags (pivot): --rows <a,b> --columns <c,d> --metrics <x,y>
flags (funnel): --step <event> (repeatable) or --steps <json>; --breakdown <dim>;
                --next-action <dim> [--next-action-limit <n>]; --segments <json>

examples:
  ${BIN} reports run 123456789 --dimensions date --metrics sessions,activeUsers
  ${BIN} reports run 123456789 --dimensions pagePath --metrics screenPageViews --where 'pagePath=^/blog' --date-range 30d --limit 10
  ${BIN} reports run 123456789 --dimensions date --metrics sessions --compare
  ${BIN} reports run 123456789 --dimensions sourceMedium --metrics sessions,conversions --where 'sessions>100' --order-by conversions desc
  ${BIN} reports realtime 123456789 --dimensions country --metrics activeUsers
  ${BIN} reports realtime 123456789 --dimensions minutesAgo --metrics eventCount --minutes 5
  ${BIN} reports funnel 123456789 --step session_start --step view_item --step purchase --breakdown deviceCategory
  ${BIN} reports conversions 123456789 --dimensions campaignName --metrics advertiserAdCost,returnOnAdSpendByInteractionDate --attribution LAST_CLICK
  ${BIN} reports pivot 123456789 --rows date --columns deviceCategory --metrics sessions
  ${BIN} reports compatibility 123456789 --dimensions date,pagePath --metrics sessions
  ${BIN} reports quota 123456789`;

const DATE_RANGE_FLAG: FlagDefinition = { type: "string", multiple: true };
const WHERE_FLAG: FlagDefinition = { type: "string", multiple: true };
const ORDER_BY_FLAG: FlagDefinition = { type: "string", multiple: true };

const RUN_FLAGS = commonFlags({
  dimensions: { type: "string" },
  metrics: { type: "string" },
  "date-range": DATE_RANGE_FLAG,
  compare: { type: "boolean" },
  where: WHERE_FLAG,
  "dimension-filter": { type: "string" },
  "metric-filter": { type: "string" },
  "order-by": ORDER_BY_FLAG,
  limit: { type: "string" },
  offset: { type: "string" },
  currency: { type: "string" },
  quota: { type: "boolean" },
  "ignore-case": { type: "boolean" },
  segments: { type: "string" },
});
const CONVERSIONS_FLAGS = commonFlags({
  dimensions: { type: "string" },
  metrics: { type: "string" },
  "date-range": DATE_RANGE_FLAG,
  compare: { type: "boolean" },
  where: WHERE_FLAG,
  "dimension-filter": { type: "string" },
  "metric-filter": { type: "string" },
  "order-by": ORDER_BY_FLAG,
  limit: { type: "string" },
  offset: { type: "string" },
  currency: { type: "string" },
  quota: { type: "boolean" },
  "ignore-case": { type: "boolean" },
  attribution: { type: "string" },
  "conversion-actions": { type: "string" },
});
const REALTIME_FLAGS = commonFlags({
  dimensions: { type: "string" },
  metrics: { type: "string" },
  where: WHERE_FLAG,
  "dimension-filter": { type: "string" },
  "metric-filter": { type: "string" },
  "order-by": ORDER_BY_FLAG,
  limit: { type: "string" },
  offset: { type: "string" },
  quota: { type: "boolean" },
  "ignore-case": { type: "boolean" },
  minutes: { type: "string" },
  "minute-ranges": { type: "string" },
});
const PIVOT_FLAGS = commonFlags({
  rows: { type: "string" },
  columns: { type: "string" },
  metrics: { type: "string" },
  "date-range": DATE_RANGE_FLAG,
  where: WHERE_FLAG,
  "dimension-filter": { type: "string" },
  "metric-filter": { type: "string" },
  limit: { type: "string" },
  offset: { type: "string" },
  currency: { type: "string" },
  quota: { type: "boolean" },
  "ignore-case": { type: "boolean" },
});
const FUNNEL_FLAGS = commonFlags({
  step: { type: "string", multiple: true },
  steps: { type: "string" },
  "date-range": DATE_RANGE_FLAG,
  breakdown: { type: "string" },
  "next-action": { type: "string" },
  "next-action-limit": { type: "string" },
  segments: { type: "string" },
  quota: { type: "boolean" },
});
const COMPAT_FLAGS = commonFlags({
  dimensions: { type: "string" },
  metrics: { type: "string" },
  where: WHERE_FLAG,
  "dimension-filter": { type: "string" },
  "metric-filter": { type: "string" },
  "ignore-case": { type: "boolean" },
});
const QUOTA_FLAGS = commonFlags();

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 250_000;

/** Only these standard fields are valid in a conversions report (Data API docs). */
export const CONVERSION_DIMENSIONS = [
  "campaignName",
  "continent",
  "country",
  "defaultChannelGroup",
  "deviceCategory",
  "medium",
  "platform",
  "primaryChannelGroup",
  "source",
  "sourceMedium",
  "sourcePlatform",
  "subcontinent",
] as const;
export const CONVERSION_METRICS = [
  "advertiserAdClicks",
  "advertiserAdCost",
  "advertiserAdCostPerAllConversionsByConversionDate",
  "advertiserAdCostPerAllConversionsByInteractionDate",
  "advertiserAdCostPerClick",
  "advertiserAdImpressions",
  "allConversionsByConversionDate",
  "allConversionsByInteractionDate",
  "returnOnAdSpendByConversionDate",
  "returnOnAdSpendByInteractionDate",
  "totalRevenueByConversionDate",
  "totalRevenueByInteractionDate",
] as const;
const ATTRIBUTION_MODELS = ["DATA_DRIVEN", "LAST_CLICK", "PAID_AND_ORGANIC_DATA_DRIVEN", "PAID_AND_ORGANIC_LAST_CLICK", "ADS_PREFERRED_LAST_CLICK"] as const;

export async function reportsCommand(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "run":
      return run(rest, ctx, "v1beta");
    case "conversions":
      return conversions(rest, ctx);
    case "realtime":
      return realtime(rest, ctx);
    case "pivot":
      return pivot(rest, ctx);
    case "funnel":
      return funnel(rest, ctx);
    case "compatibility":
      return compatibility(rest, ctx);
    case "quota":
      return quotaSnapshot(rest, ctx);
    case undefined:
    case "--help":
    case "help":
      return { help_text: REPORTS_HELP };
    default:
      unknownSubcommand("reports", sub, ["run", "realtime", "pivot", "funnel", "conversions", "compatibility", "quota"]);
  }
}

interface Known {
  dimensions: string[];
  metrics: string[];
}

function knownOf(values: FlagValues, opts: { metricsRequired: boolean; commandPath: string }): Known {
  const dimensions = stringList(values, "dimensions");
  const metrics = opts.metricsRequired ? requiredStringList(values, "metrics", opts.commandPath) : stringList(values, "metrics");
  if (dimensions.length === 0) {
    throw new AxiError("--dimensions is required (comma-separated API names)", "VALIDATION_ERROR", [
      `Example: --dimensions date,country  (list names with \`${BIN} metadata <property>\`)`,
    ]);
  }
  return { dimensions, metrics };
}

function filtersOf(values: FlagValues, known: Known): ParsedFilters {
  const dimensionFilter = parseJsonFlag(values, "dimension-filter");
  const metricFilter = parseJsonFlag(values, "metric-filter");
  return parseWhere(stringList(values, "where"), known, {
    ignoreCase: values["ignore-case"] === true,
    ...(dimensionFilter && !Array.isArray(dimensionFilter) ? { dimensionFilter } : {}),
    ...(metricFilter && !Array.isArray(metricFilter) ? { metricFilter } : {}),
  });
}

function limitOffset(values: FlagValues, defaultLimit = DEFAULT_LIMIT): { limit: number; offset: number } {
  return {
    limit: optionalInt(values, "limit", { min: 1, max: MAX_LIMIT }) ?? defaultLimit,
    offset: optionalInt(values, "offset", { min: 0, max: MAX_LIMIT }) ?? 0,
  };
}

function propertyOf(positionals: string[], ctx: CommandContext, commandPath: string): ResourceRef {
  const ref = resolveProperty(optionalPositional(positionals, 0), ctx.config.defaultProperty, commandPath);
  forbidExtraPositionals(positionals, 1, commandPath);
  return ref;
}

/** The shared TOON view for runReport-shaped responses (run, conversions, realtime). */
function reportView(
  body: Record<string, unknown>,
  args: { ref: ResourceRef; commandPath: string; dateRanges?: DateRange[]; quota: boolean; limit: number; offset: number; extra?: Record<string, unknown> },
): Record<string, unknown> {
  const summary = reportSummary(body);
  const { rows, totals } = shapeReportRows(body);
  const out: Record<string, unknown> = {
    property: args.ref.id,
    ...(args.extra ?? {}),
    ...(args.dateRanges ? { date_ranges: args.dateRanges.map(describeDateRange) } : {}),
    dimensions: asRecordArray(body["dimensionHeaders"]).map((header) => asString(header["name"]) ?? "dimension"),
    metrics: asRecordArray(body["metricHeaders"]).map((header) => asString(header["name"]) ?? "metric"),
    row_count: summary.rowCount ?? rows.length,
    rows_returned: rows.length,
  };
  if (summary.sampled) {
    out["sampled"] = true;
    if (summary.sampledPercent !== undefined) out["sampled_percent"] = summary.sampledPercent;
  }
  if (summary.dataLossFromOtherRow) out["data_loss_from_other_row"] = true;
  if (summary.schemaRestrictionReason) out["schema_restricted"] = summary.schemaRestrictionReason;
  if (rows.length === 0) out["result"] = "0 rows matched";
  else out["rows"] = stableRows(rows);
  if (totals.length > 0 && rows.length > 0) out["totals"] = stableRows(totals);
  const quota = shapeQuota((body["propertyQuota"] as Record<string, unknown> | undefined) ?? undefined);
  if (args.quota && quota) out["quota"] = quota;
  out["help"] = reportHelp({
    commandPath: args.commandPath,
    property: args.ref.id,
    rowCount: summary.rowCount,
    rowsReturned: rows.length,
    limit: args.limit,
    offset: args.offset,
    sampled: summary.sampled,
  });
  return out;
}

async function run(args: string[], ctx: CommandContext, version: "v1beta"): Promise<AxiRenderable> {
  const commandPath = `${BIN} reports run`;
  const { values, positionals } = parseFlags(args, commandPath, RUN_FLAGS);
  const ref = propertyOf(positionals, ctx, commandPath);
  const known = knownOf(values, { metricsRequired: true, commandPath });
  const dateRanges = parseDateRanges(stringList(values, "date-range"), { compare: values["compare"] === true });
  const filters = filtersOf(values, known);
  const orderBys = parseOrderBy(stringList(values, "order-by"), known);
  const { limit, offset } = limitOffset(values);
  const currency = parseCurrencyCode(typeof values["currency"] === "string" ? values["currency"] : undefined, "--currency");
  const segments = parseJsonFlag(values, "segments", { allowArray: true });
  const body = buildRunRequest({ property: ref.name, dimensions: known.dimensions, metrics: known.metrics, dateRanges, filters, orderBys, limit, offset, currencyCode: currency, returnPropertyQuota: values["quota"] === true });
  if (segments) body["segments"] = segments;
  requireAuth(ctx, commandPath);
  const payload = await ctx.client.request("POST", "data", version, `${ref.name}:runReport`, { body, commandPath });
  if (values["json"] === true) return renderResult(payload ?? {}, true);
  return renderResult(reportView(payload ?? {}, { ref, commandPath, dateRanges, quota: values["quota"] === true, limit, offset }), false);
}

async function conversions(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} reports conversions`;
  const { values, positionals } = parseFlags(args, commandPath, CONVERSIONS_FLAGS);
  const ref = propertyOf(positionals, ctx, commandPath);
  const known = knownOf(values, { metricsRequired: true, commandPath });
  const badDimensions = known.dimensions.filter((name) => !(CONVERSION_DIMENSIONS as readonly string[]).includes(name));
  if (badDimensions.length > 0) {
    throw new AxiError(`--dimensions for a conversions report must be: ${CONVERSION_DIMENSIONS.join(", ")} (got: ${badDimensions.join(", ")})`, "VALIDATION_ERROR", [
      "Use `reports run` for other dimensions",
    ]);
  }
  const badMetrics = known.metrics.filter((name) => !(CONVERSION_METRICS as readonly string[]).includes(name));
  if (badMetrics.length > 0) {
    throw new AxiError(`--metrics for a conversions report must be: ${CONVERSION_METRICS.join(", ")} (got: ${badMetrics.join(", ")})`, "VALIDATION_ERROR", [
      "Use `reports run` with conversions/sessionConversionRate for other conversion numbers",
    ]);
  }
  const attributionRaw = typeof values["attribution"] === "string" ? values["attribution"].trim().toUpperCase() : undefined;
  if (attributionRaw !== undefined && !(ATTRIBUTION_MODELS as readonly string[]).includes(attributionRaw)) {
    throw new AxiError(`--attribution must be one of: ${ATTRIBUTION_MODELS.join(", ")} (got: ${values["attribution"]})`, "VALIDATION_ERROR");
  }
  const conversionActions = stringList(values, "conversion-actions").map((action) => (/^\d+$/.test(action) ? `conversionActions/${action}` : action));
  const dateRanges = parseDateRanges(stringList(values, "date-range"), { compare: values["compare"] === true });
  const filters = filtersOf(values, known);
  const orderBys = parseOrderBy(stringList(values, "order-by"), known);
  const { limit, offset } = limitOffset(values);
  const currency = parseCurrencyCode(typeof values["currency"] === "string" ? values["currency"] : undefined, "--currency");
  const attributionModel = attributionRaw ?? "DATA_DRIVEN";

  const body = buildRunRequest({
    property: ref.name,
    dimensions: known.dimensions,
    metrics: known.metrics,
    dateRanges,
    filters,
    orderBys,
    limit,
    offset,
    currencyCode: currency,
    returnPropertyQuota: values["quota"] === true,
    extra: { conversionSpec: { attributionModel, ...(conversionActions.length > 0 ? { conversionActions } : {}) } },
  });
  requireAuth(ctx, commandPath);
  const payload = await ctx.client.request("POST", "data", "v1alpha", `${ref.name}:runReport`, { body, commandPath });
  if (values["json"] === true) return renderResult(payload ?? {}, true);
  return renderResult(
    reportView(payload ?? {}, {
      ref,
      commandPath,
      dateRanges,
      quota: values["quota"] === true,
      limit,
      offset,
      extra: { attribution: attributionModel, conversion_actions: conversionActions.length > 0 ? conversionActions : "all" },
    }),
    false,
  );
}

async function realtime(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} reports realtime`;
  const { values, positionals } = parseFlags(args, commandPath, REALTIME_FLAGS);
  const ref = propertyOf(positionals, ctx, commandPath);
  const known = knownOf(values, { metricsRequired: true, commandPath });
  const filters = filtersOf(values, known);
  const orderBys = parseOrderBy(stringList(values, "order-by"), known);
  const { limit, offset } = limitOffset(values);

  const minutes = optionalInt(values, "minutes", { min: 1, max: 30 });
  const minuteRangesJson = parseJsonFlag(values, "minute-ranges", { allowArray: true });
  if (minutes !== undefined && minuteRangesJson !== undefined) {
    throw new AxiError("pass either --minutes or --minute-ranges, not both", "VALIDATION_ERROR");
  }
  let minuteRanges: unknown;
  if (minutes !== undefined) minuteRanges = [{ startMinutesAgo: minutes - 1, endMinutesAgo: 0 }];
  else if (minuteRangesJson !== undefined) {
    const ranges = Array.isArray(minuteRangesJson) ? minuteRangesJson : [minuteRangesJson];
    if (ranges.length > 2) throw new AxiError("at most 2 minute ranges are allowed", "VALIDATION_ERROR");
    minuteRanges = ranges;
  }

  const body: Record<string, unknown> = {
    dimensions: known.dimensions.map((name) => ({ name })),
    metrics: known.metrics.map((name) => ({ name })),
    limit,
    ...(offset > 0 ? { offset } : {}),
    returnPropertyQuota: values["quota"] === true,
  };
  if (filters.dimensionFilter) body["dimensionFilter"] = filters.dimensionFilter;
  if (filters.metricFilter) body["metricFilter"] = filters.metricFilter;
  if (orderBys) body["orderBys"] = orderBys;
  if (minuteRanges !== undefined) body["minuteRanges"] = minuteRanges;

  requireAuth(ctx, commandPath);
  const payload = await ctx.client.request("POST", "data", "v1beta", `${ref.name}:runRealtimeReport`, { body, commandPath });
  if (values["json"] === true) return renderResult(payload ?? {}, true);
  const view = reportView(payload ?? {}, { ref, commandPath, quota: values["quota"] === true, limit, offset });
  view["window"] = minutes !== undefined ? `last ${minutes} minute${minutes === 1 ? "" : "s"}` : minuteRangesJson ? "custom minute ranges" : "last 30 minutes";
  return renderResult(view, false);
}

async function pivot(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} reports pivot`;
  const { values, positionals } = parseFlags(args, commandPath, PIVOT_FLAGS);
  const ref = propertyOf(positionals, ctx, commandPath);
  const rows = stringList(values, "rows");
  const columns = stringList(values, "columns");
  const metrics = requiredStringList(values, "metrics", commandPath);
  if (rows.length === 0) throw new AxiError("--rows is required (row dimensions)", "VALIDATION_ERROR", [`Example: --rows date --columns deviceCategory --metrics sessions`]);
  if (columns.length === 0) throw new AxiError("--columns is required (column dimensions)", "VALIDATION_ERROR", [`Example: --rows date --columns deviceCategory --metrics sessions`]);
  const dateRanges = parseDateRanges(stringList(values, "date-range"));
  const filters = filtersOf(values, { dimensions: [...rows, ...columns], metrics });
  const { limit, offset } = limitOffset(values);
  const currency = parseCurrencyCode(typeof values["currency"] === "string" ? values["currency"] : undefined, "--currency");

  const body: Record<string, unknown> = {
    dimensions: [...rows, ...columns].map((name) => ({ name })),
    metrics: metrics.map((name) => ({ name })),
    dateRanges,
    pivot: [{ fieldNames: columns }],
    limit,
    ...(offset > 0 ? { offset } : {}),
    returnPropertyQuota: values["quota"] === true,
  };
  if (filters.dimensionFilter) body["dimensionFilter"] = filters.dimensionFilter;
  if (filters.metricFilter) body["metricFilter"] = filters.metricFilter;
  if (currency) body["currencyCode"] = currency;

  requireAuth(ctx, commandPath);
  const payload = await ctx.client.request("POST", "data", "v1beta", `${ref.name}:runPivotReport`, { body, commandPath });
  if (values["json"] === true) return renderResult(payload ?? {}, true);
  const shaped = pivotShape(payload ?? {}, columns);
  const out: Record<string, unknown> = {
    property: ref.id,
    date_ranges: dateRanges.map(describeDateRange),
    rows_by: rows,
    columns_by: columns,
    column_count: shaped.columns.length,
    rows_returned: shaped.rows.length,
    columns: shaped.columns,
  };
  if (shaped.rows.length === 0) out["result"] = "0 rows matched";
  else out["rows"] = stableRows(shaped.rows);
  // Aggregates: one total per (metric x column) labelled like the row columns.
  const aggregate = asRecordArray(payload?.["aggregates"])[0];
  if (aggregate) {
    const metricHeaders = asRecordArray(payload?.["metricHeaders"]).map((header) => asString(header["name"]) ?? "metric");
    const totals: Record<string, unknown> = {};
    asRecordArray(aggregate["metrics"]).forEach((metricValue, metricIndex) => {
      asRecordArray(metricValue["pivotHeaders"]).forEach((pivotEntry, pivotIndex) => {
        const labels = shaped.columns.filter((column) => column.startsWith(`${metricHeaders[metricIndex]}|`));
        asRecordArray(pivotEntry["pivotColumnHeaderEntries"]).forEach((entry, columnIndex) => {
          const label = labels[columnIndex];
          if (label) totals[label] = numericOrString(asRecordArray(entry["metricValues"])[0]?.["value"]);
        });
        void pivotIndex;
      });
    });
    if (Object.keys(totals).length > 0) out["totals"] = totals;
  }
  const quota = shapeQuota((payload?.["propertyQuota"] as Record<string, unknown> | undefined) ?? undefined);
  if (values["quota"] === true && quota) out["quota"] = quota;
  out["help"] =
    shaped.rows.length === 0
      ? ["No rows matched: widen the date range or drop --where conditions"]
      : [
          `Run \`${commandPath} ${ref.id} --rows ${rows.join(",")} --columns ${columns.join(",")} --metrics ${metrics.join(",")} --limit ${Math.min(limit * 2, MAX_LIMIT)}\` for more rows`,
          `Run \`${BIN} reports run ${ref.id} --dimensions ${[...rows, ...columns].join(",")} --metrics ${metrics.join(",")}\` for the flat equivalent`,
        ];
  return renderResult(out, false);
}

async function funnel(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} reports funnel`;
  const { values, positionals } = parseFlags(args, commandPath, FUNNEL_FLAGS);
  const ref = propertyOf(positionals, ctx, commandPath);
  const eventSteps = stringList(values, "step");
  const stepsJson = parseJsonFlag(values, "steps", { allowArray: true });
  if (eventSteps.length === 0 && stepsJson === undefined) {
    throw new AxiError("reports funnel needs at least one --step <event> (or --steps <json>)", "VALIDATION_ERROR", [
      `Example: reports funnel ${ref.id} --step session_start --step purchase`,
    ]);
  }
  if (eventSteps.length > 0 && stepsJson !== undefined) {
    throw new AxiError("pass either --step or --steps, not both", "VALIDATION_ERROR");
  }
  const steps: Array<Record<string, unknown>> = eventSteps.map((event) => ({
    name: event,
    filterExpression: { funnelEventFilter: { eventName: event } },
  }));
  const rawSteps = stepsJson === undefined ? [] : Array.isArray(stepsJson) ? stepsJson : [stepsJson];
  rawSteps.forEach((raw, index) => {
    if (Array.isArray(raw) || typeof raw !== "object" || raw === null) {
      throw new AxiError(`--steps #${index + 1} must be an object`, "VALIDATION_ERROR");
    }
    const step = raw as Record<string, unknown>;
    if (step["filterExpression"]) {
      steps.push({ ...(typeof step["name"] === "string" ? { name: step["name"] } : { name: `Step ${index + 1}` }), filterExpression: step["filterExpression"] });
    } else if (typeof step["event"] === "string") {
      steps.push({ name: typeof step["name"] === "string" ? step["name"] : step["event"], filterExpression: { funnelEventFilter: { eventName: step["event"] } } });
    } else {
      throw new AxiError(`--steps #${index + 1} needs either "filterExpression" or "event"`, "VALIDATION_ERROR", [
        `Simple: --steps '[{"name":"Purchase","event":"purchase"}]'`,
      ]);
    }
  });
  const breakdown = typeof values["breakdown"] === "string" ? values["breakdown"].trim() : undefined;
  const nextAction = typeof values["next-action"] === "string" ? values["next-action"].trim() : undefined;
  const nextActionLimit = optionalInt(values, "next-action-limit", { min: 1, max: 100 });
  const dateRanges = parseDateRanges(stringList(values, "date-range"));
  const segments = parseJsonFlag(values, "segments", { allowArray: true });

  const body: Record<string, unknown> = {
    funnel: { steps },
    returnPropertyQuota: values["quota"] === true,
  };
  if (stringList(values, "date-range").length > 0) body["dateRanges"] = dateRanges;
  if (breakdown) body["funnelBreakdown"] = { breakdownDimension: { name: breakdown } };
  if (nextAction) body["funnelNextAction"] = { nextActionDimension: { name: nextAction }, ...(nextActionLimit !== undefined ? { limit: nextActionLimit } : {}) };
  if (segments) body["segments"] = segments;

  requireAuth(ctx, commandPath);
  const payload = await ctx.client.request("POST", "data", "v1alpha", `${ref.name}:runFunnelReport`, { body, commandPath });
  if (values["json"] === true) return renderResult(payload ?? {}, true);
  const shaped = funnelShape(payload ?? {});
  const out: Record<string, unknown> = {
    property: ref.id,
    ...(stringList(values, "date-range").length > 0 ? { date_ranges: dateRanges.map(describeDateRange) } : {}),
    ...shaped,
  };
  const table = payload?.["funnelTable"];
  const tableRecord = table && typeof table === "object" && !Array.isArray(table) ? (table as Record<string, unknown>) : undefined;
  if (nextAction && tableRecord) {
    const values_ = asRecordArray(tableRecord["nextActionDimension"])[0]?.["values"];
    if (Array.isArray(values_)) out["next_actions"] = values_.map((item) => (typeof item === "object" && item !== null ? ((item as Record<string, unknown>)["value"] ?? item) : item));
  }
  const quota = shapeQuota((payload?.["propertyQuota"] as Record<string, unknown> | undefined) ?? undefined);
  if (values["quota"] === true && quota) out["quota"] = quota;
  out["help"] = [
    `Run \`${commandPath} ${ref.id} ${eventSteps.map((event) => `--step ${event}`).join(" ")}${breakdown ? ` --breakdown ${breakdown}` : ""}${nextAction ? ` --next-action ${nextAction}` : ""} --date-range 30d\` for a longer window`,
    `Run \`${BIN} reports run ${ref.id} --dimensions eventName --metrics eventCount --where 'eventName=[${steps.map((step) => step["name"]).join(",")}]'\` for raw counts`,
    "percentages: completion_pct is users at this step relative to the first step; abandon_pct is abandoned / users at this step",
  ];
  return renderResult(out, false);
}

async function compatibility(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} reports compatibility`;
  const { values, positionals } = parseFlags(args, commandPath, COMPAT_FLAGS);
  const ref = propertyOf(positionals, ctx, commandPath);
  const known = knownOf(values, { metricsRequired: true, commandPath });
  const filters = filtersOf(values, known);
  const body: Record<string, unknown> = {
    dimensions: known.dimensions.map((name) => ({ name })),
    metrics: known.metrics.map((name) => ({ name })),
  };
  if (filters.dimensionFilter) body["dimensionFilter"] = filters.dimensionFilter;
  if (filters.metricFilter) body["metricFilter"] = filters.metricFilter;
  requireAuth(ctx, commandPath);
  const payload = await ctx.client.request("POST", "data", "v1beta", `${ref.name}:checkCompatibility`, { body, commandPath });
  if (values["json"] === true) return renderResult(payload ?? {}, true);
  const dims = asRecordArray(payload?.["dimensionMetadata"]).map((item) => ({ api_name: asString(item["apiName"]) ?? null, compatibility: (asString(item["compatibility"]) ?? "").toLowerCase() || null }));
  const mets = asRecordArray(payload?.["metricMetadata"]).map((item) => ({ api_name: asString(item["apiName"]) ?? null, compatibility: (asString(item["compatibility"]) ?? "").toLowerCase() || null }));
  const incompatible = [...dims, ...mets].filter((item) => item.compatibility !== "compatible").length;
  return renderResult(
    {
      property: ref.id,
      compatible: incompatible === 0,
      incompatible,
      dimensions: stableRows(dims),
      metrics: stableRows(mets),
      help: incompatible === 0 ? [`Run \`${BIN} reports run ${ref.id} --dimensions ${known.dimensions.join(",")} --metrics ${known.metrics.join(",")}\``] : ["Drop or replace the INCOMPATIBLE fields; see https://developers.google.com/analytics/devguides/reporting/data/v1/api-schema"],
    },
    false,
  );
}

async function quotaSnapshot(args: string[], ctx: CommandContext): Promise<AxiRenderable> {
  const commandPath = `${BIN} reports quota`;
  const { values, positionals } = parseFlags(args, commandPath, QUOTA_FLAGS);
  const ref = propertyOf(positionals, ctx, commandPath);
  requireAuth(ctx, commandPath);
  const payload = await ctx.client.request("GET", "data", "v1alpha", `${ref.name}/propertyQuotasSnapshot`, { commandPath });
  if (values["json"] === true) return renderResult(payload ?? {}, true);
  const shaped = shapeQuota(payload ?? {}) ?? {};
  const entries = Object.entries(shaped) as Array<[string, unknown]>;
  const percentages = entries.map(([key, value]) => {
    const record = value as Record<string, unknown>;
    const consumed = Number(record["consumed"]);
    const remaining = Number(record["remaining"]);
    return Number.isFinite(consumed) && Number.isFinite(remaining) && consumed + remaining > 0 ? `${key} ${Math.round((consumed / (consumed + remaining)) * 100)}%` : null;
  });
  return renderResult(
    {
      property: ref.id,
      ...shaped,
      used: percentages.filter((line): line is string => line !== null),
      help: [
        "Quotas reset at the top of the hour and daily (Pacific time); 429s list the exhausted dimension in their message",
        `Run \`${BIN} reports run ${ref.id} --dimensions date --metrics sessions --quota\` to see quota alongside a report`,
      ],
    },
    false,
  );
}

