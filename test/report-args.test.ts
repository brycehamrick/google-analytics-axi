import { describe, expect, it } from "vitest";
import { parseDateRanges, resolveDateToken } from "../src/lib/dates.js";
import { parseWhere } from "../src/lib/where.js";
import { buildRunRequest, funnelShape, parseOrderBy, pivotShape, reportSummary, shapeReportRows, shapeQuota } from "../src/lib/report.js";
import { parsePropertyRef, resolveProperty } from "../src/lib/property.js";
import { codeOf } from "./helpers";

const TODAY = new Date("2026-12-26T12:00:00Z");

describe("date ranges", () => {
  it("defaults to the last 7 days with GA UI semantics (6daysAgo..today)", () => {
    expect(parseDateRanges([])).toEqual([{ startDate: "6daysAgo", endDate: "today" }]);
    expect(parseDateRanges(["7d"])).toEqual([{ startDate: "6daysAgo", endDate: "today" }]);
    expect(parseDateRanges(["1d", "30d", "yesterday", "today"])).toEqual([
      { startDate: "today", endDate: "today" },
      { startDate: "29daysAgo", endDate: "today" },
      { startDate: "yesterday", endDate: "yesterday" },
      { startDate: "today", endDate: "today" },
    ]);
  });

  it("accepts absolute ranges, mixed relative tokens and names", () => {
    expect(parseDateRanges(["2026-01-01"])).toEqual([{ startDate: "2026-01-01", endDate: "2026-01-01" }]);
    expect(parseDateRanges(["2026-01-01..2026-01-31"])).toEqual([{ startDate: "2026-01-01", endDate: "2026-01-31" }]);
    expect(parseDateRanges(["30daysAgo..yesterday"])).toEqual([{ startDate: "30daysAgo", endDate: "yesterday" }]);
    expect(parseDateRanges(["q1=2026-01-01..2026-03-31", "q2=2026-04-01..today"])).toEqual([
      { name: "q1", startDate: "2026-01-01", endDate: "2026-03-31" },
      { name: "q2", startDate: "2026-04-01", endDate: "today" },
    ]);
  });

  it("rejects malformed specs with VALIDATION_ERROR and the grammar in the hint", () => {
    for (const bad of ["", "2026-13-01", "2026-02-30", "last week", "2026-01-31..2026-01-01", "a..b", "0d", "4000d", "x=", "1..2..3", "5daysAgo..later"]) {
      let caught: unknown;
      try {
        parseDateRanges([bad]);
      } catch (e) {
        caught = e;
      }
      expect(caught, bad).toBeDefined();
      expect(codeOf(caught), bad).toBe("VALIDATION_ERROR");
    }
    expect(() => parseDateRanges(["1", "2", "3", "4", "5"])).toThrow(/at most 4/);
    expect(() => parseDateRanges(["a=7d", "a=30d"])).toThrow(/unique/);
  });

  it("resolveDateToken resolves relative tokens against a given today", () => {
    expect(resolveDateToken("today", TODAY, "x")).toBe("2026-12-26");
    expect(resolveDateToken("yesterday", TODAY, "x")).toBe("2026-12-25");
    expect(resolveDateToken("30daysAgo", TODAY, "x")).toBe("2026-11-26");
    expect(resolveDateToken("2028-02-29", TODAY, "x")).toBe("2028-02-29");
    expect(() => resolveDateToken("2026-02-29", TODAY, "x")).toThrow(/invalid date/);
  });

  it("--compare appends the preceding period of equal length", () => {
    expect(parseDateRanges(["7d"], { compare: true, today: TODAY })).toEqual([
      { startDate: "6daysAgo", endDate: "today", name: "current" },
      { startDate: "2026-12-13", endDate: "2026-12-19", name: "previous" },
    ]);
    expect(parseDateRanges(["2026-12-01..2026-12-10"], { compare: true, today: TODAY })).toEqual([
      { startDate: "2026-12-01", endDate: "2026-12-10", name: "current" },
      { startDate: "2026-11-21", endDate: "2026-11-30", name: "previous" },
    ]);
    expect(parseDateRanges(["a=7d", "b=yesterday"], { compare: true, today: TODAY })).toEqual([
      { startDate: "6daysAgo", endDate: "today", name: "a" },
      { startDate: "2026-12-13", endDate: "2026-12-19", name: "a_prev" },
      { startDate: "yesterday", endDate: "yesterday", name: "b" },
      { startDate: "2026-12-24", endDate: "2026-12-24", name: "b_prev" },
    ]);
    expect(() => parseDateRanges(["7d", "30d", "90d"], { compare: true })).toThrow(/at most 2/);
  });
});

describe("--where grammar", () => {
  const known = { dimensions: ["country", "pagePath", "audienceId"], metrics: ["sessions", "purchaseRevenue"] };

  it("compiles string, numeric, list, between, empty and negated conditions to the right slot", () => {
    const filters = parseWhere(
      ["country=US", "pagePath=~blog", "pagePath=^/products", "pagePath=$.pdf", "sessions>100", "purchaseRevenue=10..25", "sessions>=5", "purchaseRevenue<=99.5", "country=[US,CA]", "audienceId=\"123\"", "audienceId=@empty", "country!=google"],
      known,
    );
    expect(filters.dimensionFilter).toEqual({
      and_group: {
        expressions: [
          { filter: { field_name: "country", string_filter: { match_type: "EXACT", value: "US", case_sensitive: true } } },
          { filter: { field_name: "pagePath", string_filter: { match_type: "CONTAINS", value: "blog", case_sensitive: true } } },
          { filter: { field_name: "pagePath", string_filter: { match_type: "BEGINS_WITH", value: "/products", case_sensitive: true } } },
          { filter: { field_name: "pagePath", string_filter: { match_type: "ENDS_WITH", value: ".pdf", case_sensitive: true } } },
          { filter: { field_name: "country", in_list_filter: { values: ["US", "CA"], case_sensitive: true } } },
          { filter: { field_name: "audienceId", string_filter: { match_type: "EXACT", value: "123", case_sensitive: true } } },
          { filter: { field_name: "audienceId", empty_filter: {} } },
          { not_expression: { filter: { field_name: "country", string_filter: { match_type: "EXACT", value: "google", case_sensitive: true } } } },
        ],
      },
    });
    expect(filters.metricFilter).toEqual({
      and_group: {
        expressions: [
          { filter: { field_name: "sessions", numeric_filter: { operation: "GREATER_THAN", value: { int64_value: "100" } } } },
          { filter: { field_name: "purchaseRevenue", between_filter: { from_value: { int64_value: "10" }, to_value: { int64_value: "25" } } } },
          { filter: { field_name: "sessions", numeric_filter: { operation: "GREATER_THAN_OR_EQUAL", value: { int64_value: "5" } } } },
          { filter: { field_name: "purchaseRevenue", numeric_filter: { operation: "LESS_THAN_OR_EQUAL", value: { double_value: 99.5 } } } },
        ],
      },
    });
  });

  it("a single condition needs no and_group, --ignore-case applies to string filters", () => {
    expect(parseWhere(["sessions<10"], known).metricFilter).toEqual({ filter: { field_name: "sessions", numeric_filter: { operation: "LESS_THAN", value: { int64_value: "10" } } } });
    expect(parseWhere(["country=us"], known, { ignoreCase: true }).dimensionFilter).toEqual({ filter: { field_name: "country", string_filter: { match_type: "EXACT", value: "us", case_sensitive: false } } });
  });

  it("ANDs raw JSON filters with --where conditions", () => {
    const raw = { orGroup: { expressions: [] } };
    const filters = parseWhere(["country=US"], known, { dimensionFilter: raw });
    expect((filters.dimensionFilter as { and_group: { expressions: unknown[] } }).and_group.expressions[0]).toBe(raw);
  });

  it("fails locally on unknown fields, bad operators, or numeric comparisons with text", () => {
    for (const bad of ["foo=1", "sessions>abc", "pagePath", "=US", "country=", "9x=1", "country=~@empty"]) {
      let caught: unknown;
      try {
        parseWhere([bad], known);
      } catch (e) {
        caught = e;
      }
      expect(caught, bad).toBeDefined();
      expect(codeOf(caught), bad).toBe("VALIDATION_ERROR");
    }
  });
});

describe("order by", () => {
  const known = { dimensions: ["date", "pagePath"], metrics: ["sessions", "conversions"] };
  it("defaults to the first metric descending, supports directions, -prefix and none", () => {
    expect(parseOrderBy([], known)).toEqual([{ metric: { metric_name: "sessions" }, desc: true }]);
    expect(parseOrderBy(["none"], known)).toBeUndefined();
    expect(parseOrderBy(["pagePath", "-sessions", "date:asc", "conversions desc"], known)).toEqual([
      { dimension: { dimension_name: "pagePath" }, desc: false },
      { metric: { metric_name: "sessions" }, desc: true },
      { dimension: { dimension_name: "date" }, desc: false },
      { metric: { metric_name: "conversions" }, desc: true },
    ]);
  });
  it("rejects unknown fields and malformed specs", () => {
    for (const bad of ["foo", "sessions sideways", "a b c", "none", ""]) {
      let caught: unknown;
      try {
        parseOrderBy([bad], known);
      } catch (e) {
        caught = e;
      }
      if (bad === "none") {
        expect(caught).toBeUndefined();
      } else {
        expect(caught, bad).toBeDefined();
        expect(codeOf(caught), bad).toBe("VALIDATION_ERROR");
      }
    }
  });
});

describe("request building and shaping", () => {
  it("buildRunRequest uses camelCase REST fields and omits absent slots", () => {
    expect(buildRunRequest({ property: "properties/1", dimensions: ["date"], metrics: ["sessions"], filters: {}, returnPropertyQuota: false, extra: { conversionSpec: { attributionModel: "LAST_CLICK" } } })).toEqual({
      dimensions: [{ name: "date" }],
      metrics: [{ name: "sessions" }],
      conversionSpec: { attributionModel: "LAST_CLICK" },
    });
    const full = buildRunRequest({
      property: "properties/1",
      dimensions: ["date"],
      metrics: ["sessions"],
      dateRanges: [{ startDate: "7daysAgo", endDate: "yesterday" }],
      filters: { dimensionFilter: { filter: { field_name: "date" } }, metricFilter: { filter: { field_name: "sessions" } } },
      orderBys: [{ metric: { metric_name: "sessions" }, desc: true }],
      limit: 10,
      offset: 20,
      currencyCode: "USD",
      returnPropertyQuota: true,
    });
    expect(full).toEqual({
      dimensions: [{ name: "date" }],
      metrics: [{ name: "sessions" }],
      dateRanges: [{ startDate: "7daysAgo", endDate: "yesterday" }],
      dimensionFilter: { filter: { field_name: "date" } },
      metricFilter: { filter: { field_name: "sessions" } },
      orderBys: [{ metric: { metric_name: "sessions" }, desc: true }],
      limit: 10,
      offset: 20,
      currencyCode: "USD",
      returnPropertyQuota: true,
    });
  });

  it("shapeReportRows keys rows and totals by header names and numericises values", () => {
    const body = {
      dimensionHeaders: [{ name: "date" }, { name: "country" }],
      metricHeaders: [{ name: "sessions" }, { name: "bounceRate" }],
      rows: [{ dimensionValues: [{ value: "2026-12-20" }, { value: "US" }], metricValues: [{ value: "120" }, { value: "0.5123" }] }],
      totals: [{ metricValues: [{ value: "120" }, { value: "0.5123" }] }],
      rowCount: 1,
      samplingMetadatas: [{ samplesReadCount: "2500", samplingSpaceSize: "10000" }],
    };
    const { rows, totals } = shapeReportRows(body);
    expect(rows).toEqual([{ date: "2026-12-20", country: "US", sessions: 120, bounceRate: 0.5123 }]);
    expect(totals).toEqual([{ sessions: 120, bounceRate: 0.5123 }]);
    expect(reportSummary(body)).toEqual({ rowCount: 1, rowsReturned: 1, sampled: true, sampledPercent: 25 });
    expect(reportSummary({ rows: [], metadata: { dataLossFromOtherRow: true, schemaRestrictionResponse: [{ reason: "Sensitive" }] } })).toMatchObject({ rowsReturned: 0, dataLossFromOtherRow: true, schemaRestrictionReason: "Sensitive" });
  });

  it("shapeQuota flattens {consumed, remaining} blocks", () => {
    expect(shapeQuota({ tokensPerDay: { consumed: 10, remaining: 90 }, tokensPerHour: { consumed: 1, remaining: 9 } })).toEqual({ tokensPerDay: { consumed: 10, remaining: 90 }, tokensPerHour: { consumed: 1, remaining: 9 } });
    expect(shapeQuota(undefined)).toBeUndefined();
    expect(shapeQuota({})).toBeUndefined();
  });

  it("funnelShape derives step users, completion and abandon percentages and breakdown rows", () => {
    const body = {
      funnelVisualization: {
        rows: [
          { dimensionValues: [{ value: "First visit" }, { value: "COMPLETED" }], metricValues: [{ value: "1000" }] },
          { dimensionValues: [{ value: "First visit" }, { value: "ABANDONED" }], metricValues: [{ value: "400" }] },
          { dimensionValues: [{ value: "Purchase" }, { value: "COMPLETED" }], metricValues: [{ value: "250" }] },
          { dimensionValues: [{ value: "Purchase" }, { value: "ABANDONED" }], metricValues: [{ value: "750" }] },
        ],
      },
      funnelTable: {
        breakdownDimension: "deviceCategory",
        rows: [
          { dimensionValues: [{ value: "desktop" }], segmentBreakdowns: [{ metricValues: [{ value: "700" }] }, { metricValues: [{ value: "200" }] }] },
          { dimensionValues: [{ value: "mobile" }], segmentBreakdowns: [{ metricValues: [{ value: "300" }] }, { metricValues: [{ value: "50" }] }] },
        ],
      },
    };
    expect(funnelShape(body)).toEqual({
      steps: [
        { step: 1, name: "First visit", users: 1000, completion_pct: 100, abandoned: 400, abandon_pct: 40 },
        { step: 2, name: "Purchase", users: 250, completion_pct: 25, abandoned: 750, abandon_pct: 300 },
      ],
      by_deviceCategory: [
        { deviceCategory: "desktop", step_1: 700, step_2: 200 },
        { deviceCategory: "mobile", step_1: 300, step_2: 50 },
      ],
    });
  });

  it("pivotShape labels columns metric|value and maps cells by index", () => {
    const body = {
      dimensionHeaders: [{ name: "date" }],
      metricHeaders: [{ name: "sessions" }],
      pivotHeaders: [{ pivotDimensionHeaders: [{ fieldValues: [{ value: "desktop" }] }, { fieldValues: [{ value: "mobile" }] }] }],
      rows: [
        {
          dimensionValues: [{ value: "2026-12-20" }],
          metricValues: [{ pivotHeaders: [{ pivotColumnHeaderEntries: [{ metricValues: [{ value: "10" }] }, { metricValues: [{ value: "5" }] }] }] }],
        },
      ],
    };
    expect(pivotShape(body, ["deviceCategory"])).toEqual({
      columns: ["sessions|desktop", "sessions|mobile"],
      rows: [{ date: "2026-12-20", "sessions|desktop": 10, "sessions|mobile": 5 }],
    });
  });
});

describe("property refs", () => {
  it("accepts numeric ids and properties/<id>, rejecting anything else", () => {
    expect(parsePropertyRef("123")).toEqual({ id: "123", name: "properties/123" });
    expect(parsePropertyRef(" properties/123/ ")).toEqual({ id: "123", name: "properties/123" });
    for (const bad of ["abc", "properties/", "12a", "properties/abc", ""]) {
      let caught: unknown;
      try {
        parsePropertyRef(bad);
      } catch (e) {
        caught = e;
      }
      expect(codeOf(caught), bad).toBe("VALIDATION_ERROR");
    }
  });

  it("resolveProperty prefers the positional, then GA_PROPERTY, then explains both routes", () => {
    expect(resolveProperty("111", "222", "cmd")).toEqual({ id: "111", name: "properties/111" });
    expect(resolveProperty(undefined, "222", "cmd")).toEqual({ id: "222", name: "properties/222" });
    let caught: unknown;
    try {
      resolveProperty(undefined, undefined, "cmd");
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe("VALIDATION_ERROR");
    expect(JSON.stringify((caught as { suggestions: string[] }).suggestions)).toContain("GA_PROPERTY");
  });
});
