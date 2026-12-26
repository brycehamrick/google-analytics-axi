import { describe, expect, it } from "vitest";
import { AxiError } from "axi-sdk-js";
import { reportsCommand, CONVERSION_DIMENSIONS, CONVERSION_METRICS } from "../src/commands/reports";
import { codeOf, contextFor, SAMPLE_REPORT, unauthenticatedContext } from "./helpers";

function out(result: unknown): Record<string, unknown> {
  expect(typeof result).toBe("object");
  return result as Record<string, unknown>;
}

async function expectValidation(run: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(AxiError);
  expect(codeOf(caught)).toBe("VALIDATION_ERROR");
  expect((caught as AxiError).message).toMatch(pattern);
}

describe("reports run", () => {
  it("builds a camelCase RunReportRequest with defaults: 7d, limit 25, first metric desc", async () => {
    const { ctx, calls } = contextFor([SAMPLE_REPORT]);
    const result = out(await reportsCommand(["run", "123456789", "--dimensions", "date,country", "--metrics", "sessions,activeUsers"], ctx));
    expect(calls[0]).toMatchObject({ method: "POST", surface: "data", version: "v1beta", path: "properties/123456789:runReport" });
    expect(calls[0]!.body).toEqual({
      dimensions: [{ name: "date" }, { name: "country" }],
      metrics: [{ name: "sessions" }, { name: "activeUsers" }],
      dateRanges: [{ startDate: "6daysAgo", endDate: "today" }],
      orderBys: [{ metric: { metric_name: "sessions" }, desc: true }],
      limit: 25,
    });
    expect(result["property"]).toBe("123456789");
    expect(result["date_ranges"]).toEqual(["6daysAgo..today"]);
    expect(result["row_count"]).toBe(2);
    expect(result["rows"]).toEqual([
      { date: "2026-12-20", country: "US", sessions: 120, activeUsers: 80 },
      { date: "2026-12-20", country: "GB", sessions: 30, activeUsers: 25 },
    ]);
    expect(result["totals"]).toEqual([{ sessions: 150, activeUsers: 105 }]);
    expect(result["sampled"]).toBeUndefined();
    expect(JSON.stringify(result["help"])).toContain("reports run 123456789");
  });

  it("passes filters, order, paging, currency, quota, segments and compare through", async () => {
    const { ctx, calls } = contextFor([{ ...SAMPLE_REPORT, propertyQuota: { tokensPerDay: { consumed: 5, remaining: 95 } }, samplingMetadatas: [{ samplesReadCount: "1", samplingSpaceSize: "4" }] }]);
    await reportsCommand(
      [
        "run",
        "123456789",
        "--dimensions",
        "date,country",
        "--metrics",
        "sessions",
        "--date-range",
        "30daysAgo..yesterday",
        "--compare",
        "--where",
        "country=US",
        "--where",
        "sessions>10",
        "--order-by",
        "date asc",
        "--order-by=-sessions",
        "--limit",
        "5",
        "--offset",
        "10",
        "--currency",
        "eur",
        "--quota",
        "--segments",
        '[{"userSegment":{}}]',
        "--metric-filter",
        '{"filter":{"field_name":"sessions","numeric_filter":{"operation":"GREATER_THAN","value":{"int64_value":"100"}}}}',
      ],
      ctx,
    );
    const body = calls[0]!.body as Record<string, unknown>;
    expect(body["dateRanges"]).toEqual([
      { startDate: "30daysAgo", endDate: "yesterday", name: "current" },
      expect.objectContaining({ name: "previous", startDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }),
    ]);
    expect(body["dimensionFilter"]).toEqual({ filter: { field_name: "country", string_filter: { match_type: "EXACT", value: "US", case_sensitive: true } } });
    expect((body["metricFilter"] as { and_group: { expressions: unknown[] } }).and_group.expressions).toHaveLength(2);
    expect(body["orderBys"]).toEqual([
      { dimension: { dimension_name: "date" }, desc: false },
      { metric: { metric_name: "sessions" }, desc: true },
    ]);
    expect(body["limit"]).toBe(5);
    expect(body["offset"]).toBe(10);
    expect(body["currencyCode"]).toBe("EUR");
    expect(body["returnPropertyQuota"]).toBe(true);
    expect(body["segments"]).toEqual([{ userSegment: {} }]);
  });

  it("prints sampling, schema restriction and quota rollups when present", async () => {
    const { ctx } = contextFor([
      { ...SAMPLE_REPORT, samplingMetadatas: [{ samplesReadCount: "2500", samplingSpaceSize: "10000" }], propertyQuota: { tokensPerDay: { consumed: 5, remaining: 95 } }, metadata: { dataLossFromOtherRow: true, schemaRestrictionResponse: [{ reason: "Sensitive metrics" }] } },
    ]);
    const result = out(await reportsCommand(["run", "123456789", "--dimensions", "date", "--metrics", "sessions", "--quota"], ctx));
    expect(result["sampled"]).toBe(true);
    expect(result["sampled_percent"]).toBe(25);
    expect(result["data_loss_from_other_row"]).toBe(true);
    expect(result["schema_restricted"]).toBe("Sensitive metrics");
    expect(result["quota"]).toEqual({ tokensPerDay: { consumed: 5, remaining: 95 } });
  });

  it("renders a definitive empty state and the paging hint from rowCount", async () => {
    const empty = contextFor([{ dimensionHeaders: [], metricHeaders: [], rows: [], rowCount: 0 }]);
    const result = out(await reportsCommand(["run", "1", "--dimensions", "date", "--metrics", "sessions"], empty.ctx));
    expect(result["result"]).toBe("0 rows matched");
    expect(result["rows"]).toBeUndefined();
    const paged = contextFor([{ ...SAMPLE_REPORT, rowCount: 100 }]);
    const result2 = out(await reportsCommand(["run", "1", "--dimensions", "date", "--metrics", "sessions", "--limit", "2"], paged.ctx));
    expect(result2["row_count"]).toBe(100);
    expect(JSON.stringify(result2["help"])).toContain("--offset 2");
  });

  it("validates every flag locally before auth or network", async () => {
    const { ctx, calls } = contextFor([SAMPLE_REPORT]);
    await expectValidation(() => reportsCommand(["run", "1", "--dimensions", "date"], ctx), /--metrics is required/);
    await expectValidation(() => reportsCommand(["run", "1", "--metrics", "sessions"], ctx), /--dimensions is required/);
    await expectValidation(() => reportsCommand(["run", "1", "--dimensions", "date", "--metrics", "sessions", "--limit", "300000"], ctx), /between 1 and 250000/);
    await expectValidation(() => reportsCommand(["run", "1", "--dimensions", "date", "--metrics", "sessions", "--currency", "EURO"], ctx), /ISO 4217/);
    await expectValidation(() => reportsCommand(["run", "1", "--dimensions", "date", "--metrics", "sessions", "--order-by", "nope"], ctx), /not among the requested/);
    await expectValidation(() => reportsCommand(["run", "1", "--dimensions", "date", "--metrics", "sessions", "--segments", "{bad"], ctx), /valid JSON/);
    const noDefault = contextFor([SAMPLE_REPORT], { defaultProperty: undefined });
    await expectValidation(() => reportsCommand(["run"], noDefault.ctx), /needs a property/);
    await expectValidation(() => reportsCommand(["run", "1", "--dimensions", "date", "--metrics", "sessions", "--order-by", "-sessions"], ctx), /ambiguous/);
    expect(calls).toHaveLength(0);
    const { ctx: noAuth } = unauthenticatedContext();
    let caught: unknown;
    try {
      await reportsCommand(["run", "1", "--dimensions", "date", "--metrics", "sessions"], noAuth);
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe("AUTH_REQUIRED");
  });

  it("--json returns the raw API body", async () => {
    const { ctx } = contextFor([SAMPLE_REPORT]);
    const raw = (await reportsCommand(["run", "1", "--dimensions", "date", "--metrics", "sessions", "--json"], ctx)) as string;
    expect(JSON.parse(raw)).toEqual(SAMPLE_REPORT);
  });
});

describe("reports realtime / pivot / funnel / conversions / compatibility / quota", () => {
  it("realtime omits dateRanges, maps --minutes to a minute range and labels the window", async () => {
    const { ctx, calls } = contextFor([{ dimensionHeaders: [{ name: "country" }], metricHeaders: [{ name: "activeUsers" }], rows: [{ dimensionValues: [{ value: "US" }], metricValues: [{ value: "3" }] }] }]);
    const result = out(await reportsCommand(["realtime", "1", "--dimensions", "country", "--metrics", "activeUsers", "--minutes", "5"], ctx));
    expect(calls[0]).toMatchObject({ path: "properties/1:runRealtimeReport" });
    expect(calls[0]!.body).toEqual({
      dimensions: [{ name: "country" }],
      metrics: [{ name: "activeUsers" }],
      limit: 25,
      returnPropertyQuota: false,
      orderBys: [{ metric: { metric_name: "activeUsers" }, desc: true }],
      minuteRanges: [{ startMinutesAgo: 4, endMinutesAgo: 0 }],
    });
    expect(result["window"]).toBe("last 5 minutes");
    expect(result["rows"]).toEqual([{ country: "US", activeUsers: 3 }]);
    await expectValidation(() => reportsCommand(["realtime", "1", "--dimensions", "country", "--metrics", "activeUsers", "--minutes", "31"], ctx), /between 1 and 30/);
    await expectValidation(() => reportsCommand(["realtime", "1", "--dimensions", "country", "--metrics", "activeUsers", "--minutes", "5", "--minute-ranges", "[]"], ctx), /not both/);
    await expectValidation(() => reportsCommand(["realtime", "1", "--dimensions", "country", "--metrics", "activeUsers", "--minute-ranges", "[{},{},{}]"], ctx), /at most 2/);
    await reportsCommand(["realtime", "1", "--dimensions", "country", "--metrics", "activeUsers", "--minute-ranges", '[{"startMinutesAgo":29,"endMinutesAgo":15,"name":"earlier"}]'], ctx);
    expect((calls[1]!.body as Record<string, unknown>)["minuteRanges"]).toEqual([{ startMinutesAgo: 29, endMinutesAgo: 15, name: "earlier" }]);
  });

  it("pivot sends rows+columns as dimensions with a pivot block and labels cells metric|value", async () => {
    const payload = {
      dimensionHeaders: [{ name: "date" }],
      metricHeaders: [{ name: "sessions" }],
      pivotHeaders: [{ pivotDimensionHeaders: [{ fieldValues: [{ value: "desktop" }] }, { fieldValues: [{ value: "mobile" }] }], rowCount: 1, columnCount: 2 }],
      rows: [{ dimensionValues: [{ value: "2026-12-20" }], metricValues: [{ value: "", pivotHeaders: [{ pivotColumnHeaderEntries: [{ metricValues: [{ value: "10" }] }, { metricValues: [{ value: "5" }] }] }] }] }],
      aggregates: [{ metrics: [{ pivotHeaders: [{ pivotColumnHeaderEntries: [{ metricValues: [{ value: "10" }] }, { metricValues: [{ value: "5" }] }] }] }] }],
    };
    const { ctx, calls } = contextFor([payload]);
    const result = out(await reportsCommand(["pivot", "1", "--rows", "date", "--columns", "deviceCategory", "--metrics", "sessions"], ctx));
    expect(calls[0]).toMatchObject({ path: "properties/1:runPivotReport" });
    expect(calls[0]!.body).toMatchObject({ dimensions: [{ name: "date" }, { name: "deviceCategory" }], pivot: [{ fieldNames: ["deviceCategory"] }], dateRanges: [{ startDate: "6daysAgo", endDate: "today" }] });
    expect(result["columns"]).toEqual(["sessions|desktop", "sessions|mobile"]);
    expect(result["rows"]).toEqual([{ date: "2026-12-20", "sessions|desktop": 10, "sessions|mobile": 5 }]);
    expect(result["totals"]).toEqual({ "sessions|desktop": 10, "sessions|mobile": 5 });
    await expectValidation(() => reportsCommand(["pivot", "1", "--rows", "date", "--metrics", "sessions"], ctx), /--columns is required/);
    await expectValidation(() => reportsCommand(["pivot", "1", "--columns", "deviceCategory", "--metrics", "sessions"], ctx), /--rows is required/);
  });

  it("funnel turns --step events into funnelEventFilters and shapes completion rates", async () => {
    const payload = {
      funnelVisualization: {
        rows: [
          { dimensionValues: [{ value: "session_start" }, { value: "COMPLETED" }], metricValues: [{ value: "1000" }] },
          { dimensionValues: [{ value: "view_item" }, { value: "COMPLETED" }], metricValues: [{ value: "400" }] },
          { dimensionValues: [{ value: "view_item" }, { value: "ABANDONED" }], metricValues: [{ value: "600" }] },
          { dimensionValues: [{ value: "purchase" }, { value: "COMPLETED" }], metricValues: [{ value: "100" }] },
        ],
      },
      funnelTable: { rows: [] },
    };
    const { ctx, calls } = contextFor([payload]);
    const result = out(await reportsCommand(["funnel", "1", "--step", "session_start", "--step", "view_item", "--step", "purchase", "--breakdown", "deviceCategory", "--next-action", "eventName", "--next-action-limit", "5"], ctx));
    expect(calls[0]).toMatchObject({ version: "v1alpha", path: "properties/1:runFunnelReport" });
    expect(calls[0]!.body).toEqual({
      funnel: {
        steps: [
          { name: "session_start", filterExpression: { funnelEventFilter: { eventName: "session_start" } } },
          { name: "view_item", filterExpression: { funnelEventFilter: { eventName: "view_item" } } },
          { name: "purchase", filterExpression: { funnelEventFilter: { eventName: "purchase" } } },
        ],
      },
      returnPropertyQuota: false,
      funnelBreakdown: { breakdownDimension: { name: "deviceCategory" } },
      funnelNextAction: { nextActionDimension: { name: "eventName" }, limit: 5 },
    });
    expect(result["steps"]).toEqual([
      { step: 1, name: "session_start", users: 1000, completion_pct: 100 },
      { step: 2, name: "view_item", users: 400, completion_pct: 40, abandoned: 600, abandon_pct: 150 },
      { step: 3, name: "purchase", users: 100, completion_pct: 10 },
    ]);
    await expectValidation(() => reportsCommand(["funnel", "1"], ctx), /at least one --step/);
    await expectValidation(() => reportsCommand(["funnel", "1", "--steps", '[{"name":"x"}]'], ctx), /filterExpression/);
    await reportsCommand(["funnel", "1", "--steps", '[{"name":"Buy","event":"purchase"},{"name":"Big","filterExpression":{"funnelFieldFilter":{}}}]', "--date-range", "30d"], ctx);
    expect((calls[1]!.body as Record<string, unknown>)["funnel"]).toEqual({
      steps: [
        { name: "Buy", filterExpression: { funnelEventFilter: { eventName: "purchase" } } },
        { name: "Big", filterExpression: { funnelFieldFilter: {} } },
      ],
    });
    expect((calls[1]!.body as Record<string, unknown>)["dateRanges"]).toEqual([{ startDate: "29daysAgo", endDate: "today" }]);
  });

  it("conversions validates the allowed fields, sets conversionSpec and posts to v1alpha", async () => {
    const { ctx, calls } = contextFor([SAMPLE_REPORT]);
    await expectValidation(() => reportsCommand(["conversions", "1", "--dimensions", "pagePath", "--metrics", "advertiserAdCost"], ctx), /must be: campaignName/);
    await expectValidation(() => reportsCommand(["conversions", "1", "--dimensions", "campaignName", "--metrics", "sessions"], ctx), /must be: advertiserAdClicks/);
    await expectValidation(() => reportsCommand(["conversions", "1", "--dimensions", "campaignName", "--metrics", "advertiserAdCost", "--attribution", "FIRST_TOUCH"], ctx), /DATA_DRIVEN/);
    expect(calls).toHaveLength(0);
    const result = out(await reportsCommand(["conversions", "1", "--dimensions", "campaignName,source", "--metrics", "advertiserAdCost,returnOnAdSpendByInteractionDate", "--attribution", "last_click", "--conversion-actions", "7,8"], ctx));
    expect(calls[0]).toMatchObject({ version: "v1alpha", path: "properties/1:runReport" });
    expect((calls[0]!.body as Record<string, unknown>)["conversionSpec"]).toEqual({ attributionModel: "LAST_CLICK", conversionActions: ["conversionActions/7", "conversionActions/8"] });
    expect(result["attribution"]).toBe("LAST_CLICK");
    expect(result["conversion_actions"]).toEqual(["conversionActions/7", "conversionActions/8"]);
    expect(CONVERSION_DIMENSIONS).toContain("sourceMedium");
    expect(CONVERSION_METRICS).toContain("advertiserAdCostPerClick");
  });

  it("compatibility reports incompatible fields and quota snapshots the v1alpha endpoint", async () => {
    const { ctx, calls } = contextFor([
      { dimensionMetadata: [{ apiName: "date", compatibility: "COMPATIBLE" }, { apiName: "pagePath", compatibility: "INCOMPATIBLE" }], metricMetadata: [{ apiName: "sessions", compatibility: "COMPATIBLE" }] },
      { tokensPerDay: { consumed: 25, remaining: 75 }, tokensPerHour: { consumed: 5, remaining: 5 }, concurrentQueries: { consumed: 1, remaining: 1 } },
    ]);
    const compat = out(await reportsCommand(["compatibility", "1", "--dimensions", "date,pagePath", "--metrics", "sessions"], ctx));
    expect(calls[0]).toMatchObject({ path: "properties/1:checkCompatibility" });
    expect(calls[0]!.body).toEqual({ dimensions: [{ name: "date" }, { name: "pagePath" }], metrics: [{ name: "sessions" }] });
    expect(compat["compatible"]).toBe(false);
    expect(compat["incompatible"]).toBe(1);
    expect(compat["dimensions"]).toEqual([
      { api_name: "date", compatibility: "compatible" },
      { api_name: "pagePath", compatibility: "incompatible" },
    ]);
    const quota = out(await reportsCommand(["quota", "1"], ctx));
    expect(calls[1]).toMatchObject({ method: "GET", version: "v1alpha", path: "properties/1/propertyQuotasSnapshot" });
    expect(quota["tokensPerDay"]).toEqual({ consumed: 25, remaining: 75 });
    expect(quota["used"]).toEqual(["tokensPerDay 25%", "tokensPerHour 50%", "concurrentQueries 50%"]);
  });

  it("unknown subcommands and bad flags fail loud", async () => {
    const { ctx } = contextFor([{}]);
    await expectValidation(() => reportsCommand(["pie", "1"], ctx), /unknown reports subcommand/);
    await expectValidation(() => reportsCommand(["run", "1", "--dimensions", "date", "--metrics", "sessions", "--nope"], ctx), /Unknown option|Valid flags/);
    await expectValidation(() => reportsCommand(["quota", "1", "extra"], ctx), /unexpected argument/);
  });
});
