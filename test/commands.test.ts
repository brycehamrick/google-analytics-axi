import { describe, expect, it } from "vitest";
import { accountsCommand } from "../src/commands/accounts";
import { propertiesCommand } from "../src/commands/properties";
import { keyEventsCommand } from "../src/commands/key-events";
import { customDimensionsCommand } from "../src/commands/custom-dimensions";
import { customMetricsCommand } from "../src/commands/custom-metrics";
import { annotationsCommand } from "../src/commands/annotations";
import { googleAdsLinksCommand } from "../src/commands/google-ads-links";
import { dataStreamsCommand } from "../src/commands/data-streams";
import { audiencesCommand } from "../src/commands/audiences";
import { metadataCommand } from "../src/commands/metadata";
import { AxiError } from "axi-sdk-js";
import { codeOf, contextFor, SAMPLE_KEY_EVENTS, SAMPLE_SUMMARY, unauthenticatedContext } from "./helpers";

/**
 * Admin API families against the fake client: wire paths and bodies, TOON
 * shaping, definitive empty states, local validation before any call, and the
 * --confirm / GA_READ_ONLY gates (no request without them).
 */

function output(result: unknown): Record<string, unknown> {
  expect(typeof result).toBe("object");
  return result as Record<string, unknown>;
}

async function expectValidationError(run: () => Promise<unknown>, pattern: RegExp): Promise<void> {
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

describe("accounts", () => {
  it("lists account summaries with per-account property counts and next-step ids", async () => {
    const { ctx, calls } = contextFor([SAMPLE_SUMMARY]);
    const out = output(await accountsCommand([], ctx));
    expect(calls[0]).toMatchObject({ method: "GET", surface: "admin", version: "v1beta", path: "accountSummaries", query: { pageSize: 200 } });
    expect(out["count"]).toBe(2);
    expect(out["properties"]).toBe(3);
    expect(out["accounts"]).toEqual([
      { id: "111", display_name: "Example Shops", property_count: 2 },
      { id: "222", display_name: "Other Account", property_count: 1 },
    ]);
    expect(JSON.stringify(out["help"])).toContain("accounts properties 111");
    expect(JSON.stringify(out["help"])).toContain("properties get 123456789");
  });

  it("--fields adds region/created/properties; --json is the raw body", async () => {
    const { ctx } = contextFor([SAMPLE_SUMMARY]);
    const out = output(await accountsCommand(["--fields", "region,properties"], ctx));
    const first = (out["accounts"] as Array<Record<string, unknown>>)[0]!;
    expect(first["region"]).toBe("US");
    expect(first["properties"]).toEqual([
      { id: "123456789", name: "Web" },
      { id: "987654321", name: "App" },
    ]);
    const raw = (await accountsCommand(["--json"], ctx)) as string;
    expect(JSON.parse(raw)).toEqual(SAMPLE_SUMMARY);
  });

  it("prints a definitive empty state and setup hints when nothing is visible", async () => {
    const { ctx } = contextFor([{ accountSummaries: [] }]);
    const out = output(await accountsCommand([], ctx));
    expect(out["result"]).toMatch(/0 accounts/);
    expect(JSON.stringify(out["help"])).toContain("Account users");
  });

  it("accounts properties <id> filters one account; accounts get <id> fetches it", async () => {
    const { ctx, calls } = contextFor([SAMPLE_SUMMARY, { name: "accounts/222", displayName: "Other Account", regionCode: "CA", createTime: "2026-01-01T00:00:00Z" }]);
    const out = output(await accountsCommand(["properties", "222"], ctx));
    expect(out["properties"]).toEqual([{ id: "555555555", display_name: "Blog" }]);
    const get = output(await accountsCommand(["get", "accounts/222"], ctx));
    expect(calls[1]).toMatchObject({ method: "GET", path: "accounts/222" });
    expect(get["account"]).toEqual({ id: "222", display_name: "Other Account", region: "CA", created: "2026-01-01T00:00:00Z", updated: null });
    await expectValidationError(() => accountsCommand(["properties", "abc"], ctx), /numeric account id/);
  });
});

describe("properties", () => {
  const property = { name: "properties/123456789", displayName: "Web", propertyType: "PROPERTY_TYPE_ORDINARY", timeZone: "America/New_York", currencyCode: "USD", industryCategory: "INDUSTRY_CATEGORY_SHOPPING", parent: "accounts/111", createTime: "2025-01-01T00:00:00Z" };

  it("list requires --account (the API marks filter required) and sends parent:<account>", async () => {
    const { ctx, calls } = contextFor([{ properties: [property], nextPageToken: "t1" }]);
    await expectValidationError(() => propertiesCommand(["list"], ctx), /--account is required/);
    expect(calls).toHaveLength(0);
    const out = output(await propertiesCommand(["list", "--account", "111"], ctx));
    expect(calls[0]).toMatchObject({ method: "GET", path: "properties", query: { filter: "parent:accounts/111", pageSize: 50, pageToken: undefined } });
    expect(out["properties"]).toEqual([{ id: "123456789", display_name: "Web", time_zone: "America/New_York" }]);
    expect(JSON.stringify(out["help"])).toContain("--all");
    await expectValidationError(() => propertiesCommand(["list", "--account", "111", "--fields", "nope"], ctx), /unknown field nope/);
  });

  it("get pre-computes data retention, stream count/types and key event count, degrading on failure", async () => {
    const { ctx, calls } = contextFor([
      property,
      { eventDataRetention: "DATA_RETENTION_14_MONTHS", userDataRetention: "DATA_RETENTION_14_MONTHS", resetUserDataOnNewActivity: true },
      { dataStreams: [{ type: "WEB_DATA_STREAM" }, { type: "IOS_APP_DATA_STREAM" }] },
      SAMPLE_KEY_EVENTS,
    ]);
    const out = output(await propertiesCommand(["get"], ctx)); // GA_PROPERTY default
    expect(calls.map((c) => c.path)).toEqual(["properties/123456789", "properties/123456789/dataRetentionSettings", "properties/123456789/dataStreams", "properties/123456789/keyEvents"]);
    expect(out["property"]).toMatchObject({ id: "123456789", display_name: "Web", type: "ordinary", time_zone: "America/New_York", currency: "USD", account: "111" });
    expect(out["data_retention"]).toEqual({ event_data: "14_months", user_data: "14_months", reset_on_new_activity: true });
    expect(out["streams"]).toBe(2);
    expect(out["stream_types"]).toEqual(["web", "ios"]);
    expect(out["key_events"]).toBe(2);
    expect(JSON.stringify(out["help"])).toContain("data-streams list 123456789");
  });

  it("create/update/delete are gated: no request without --confirm, refused under GA_READ_ONLY", async () => {
    const { ctx, calls } = contextFor([{ ...property }]);
    await expectValidationError(() => propertiesCommand(["create", "--account", "111", "--name", "New"], ctx), /--confirm/);
    await expectValidationError(() => propertiesCommand(["create", "--account", "111", "--name", "New", "--currency", "us-dollar", "--confirm"], ctx), /ISO 4217/);
    expect(calls).toHaveLength(0);

    const created = output(await propertiesCommand(["create", "--account", "111", "--name", "New", "--currency", "usd", "--industry", "autos", "--confirm"], ctx));
    expect(calls[0]).toMatchObject({ method: "POST", path: "properties", body: { parent: "accounts/111", displayName: "New", currencyCode: "USD", industryCategory: "INDUSTRY_CATEGORY_AUTOS" } });
    expect(created["created"]).toEqual({ id: "123456789", name: "New", account: "111", currency: "USD", industry: "INDUSTRY_CATEGORY_AUTOS" });

    const updated = output(await propertiesCommand(["update", "123456789", "--display-name", "Renamed", "--currency", "EUR", "--confirm"], ctx));
    expect(calls[1]).toMatchObject({ method: "PATCH", path: "properties/123456789", query: { updateMask: "display_name,currency_code" }, body: { displayName: "Renamed", currencyCode: "EUR" } });
    expect(updated["updated"]).toEqual({ id: "123456789", displayName: "Renamed", currencyCode: "EUR" });
    await expectValidationError(() => propertiesCommand(["update", "123456789"], ctx), /at least one of/);

    const ro = contextFor([null], { readOnly: true });
    await expectValidationError(() => propertiesCommand(["delete", "123456789", "--confirm"], ro.ctx), /GA_READ_ONLY/);
    expect(ro.calls).toHaveLength(0);
    const deleted = output(await propertiesCommand(["delete", "123456789", "--confirm"], ctx));
    expect(calls[2]).toMatchObject({ method: "DELETE", path: "properties/123456789" });
    expect(deleted["deleted"]).toMatchObject({ id: "123456789" });
  });

  it("fails with AUTH_REQUIRED before any request when no credential is configured", async () => {
    const { ctx, calls } = unauthenticatedContext();
    let caught: unknown;
    try {
      await propertiesCommand(["get"], ctx);
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe("AUTH_REQUIRED");
    expect(JSON.stringify((caught as AxiError).suggestions)).toContain("GOOGLE_APPLICATION_CREDENTIALS");
    expect(calls).toHaveLength(0);
  });
});

describe("key events", () => {
  it("lists with default value formatting and points at conversions for numbers", async () => {
    const { ctx, calls } = contextFor([SAMPLE_KEY_EVENTS]);
    const out = output(await keyEventsCommand(["list", "123456789"], ctx));
    expect(calls[0]).toMatchObject({ path: "properties/123456789/keyEvents", query: { pageSize: 50 } });
    expect(out["key_events"]).toEqual([
      { id: "1", event: "purchase", counting: "event", default_value: "9.99 USD" },
      { id: "2", event: "signup", counting: "session", default_value: null },
    ]);
    expect(JSON.stringify(out["help"])).toContain("reports conversions");
  });

  it("create mirrors the MCP validation rules (name, counting method, value+currency)", async () => {
    const { ctx, calls } = contextFor([{ name: "properties/123456789/keyEvents/9", eventName: "purchase", countingMethod: "ONCE_PER_SESSION" }]);
    await expectValidationError(() => keyEventsCommand(["create", "123456789"], ctx), /--event/);
    await expectValidationError(() => keyEventsCommand(["create", "123456789", "--event", "9bad-name", "--confirm"], ctx), /letters, digits and underscores/);
    await expectValidationError(() => keyEventsCommand(["create", "123456789", "--event", "x".repeat(41), "--confirm"], ctx), /at most 40/);
    await expectValidationError(() => keyEventsCommand(["create", "123456789", "--event", "purchase", "--counting", "SOMETIMES", "--confirm"], ctx), /ONCE_PER_EVENT/);
    await expectValidationError(() => keyEventsCommand(["create", "123456789", "--event", "purchase", "--value", "9.99", "--confirm"], ctx), /given together/);
    await expectValidationError(() => keyEventsCommand(["create", "123456789", "--event", "purchase", "--currency", "us", "--confirm"], ctx), /ISO 4217/);
    await expectValidationError(() => keyEventsCommand(["create", "123456789", "--event", "purchase"], ctx), /--confirm/);
    expect(calls).toHaveLength(0);

    const created = output(await keyEventsCommand(["create", "123456789", "--event", "purchase", "--counting", "once_per_session", "--value", "9.99", "--currency", "USD", "--confirm"], ctx));
    expect(calls[0]!.body).toEqual({ eventName: "purchase", countingMethod: "ONCE_PER_SESSION", defaultValue: { numericValue: 9.99, currencyCode: "USD" } });
    expect(created["created"]).toMatchObject({ id: "9", event: "purchase", counting: "ONCE_PER_SESSION", default_value: 9.99 });
  });

  it("update sends snake_case updateMask; delete is gated", async () => {
    const { ctx, calls } = contextFor([{ name: "properties/123456789/keyEvents/1", eventName: "purchase" }]);
    await expectValidationError(() => keyEventsCommand(["update", "123456789", "1"], ctx), /needs --counting/);
    const updated = output(await keyEventsCommand(["update", "123456789", "1", "--clear-value", "--confirm"], ctx));
    expect(calls[0]).toMatchObject({ method: "PATCH", path: "properties/123456789/keyEvents/1", query: { updateMask: "default_value" }, body: { defaultValue: null } });
    expect(updated["updated"]).toMatchObject({ id: "1", cleared: true });
    await expectValidationError(() => keyEventsCommand(["delete", "123456789", "1"], ctx), /--confirm/);
    expect(calls).toHaveLength(1);
    await keyEventsCommand(["delete", "123456789", "1", "--confirm"], ctx);
    expect(calls[1]).toMatchObject({ method: "DELETE", path: "properties/123456789/keyEvents/1" });
  });
});

describe("custom dimensions and metrics", () => {
  it("custom-dimensions create enforces scope-specific name lengths and USER-only ads flag", async () => {
    const { ctx, calls } = contextFor([{ name: "properties/1/customDimensions/3", parameterName: "plan_tier", scope: "USER", displayName: "Plan tier" }]);
    await expectValidationError(() => customDimensionsCommand(["create", "1", "--parameter", `a${"b".repeat(24)}`, "--scope", "USER", "--confirm"], ctx), /at most 24/);
    await expectValidationError(() => customDimensionsCommand(["create", "1", "--parameter", "plan_tier", "--no-ads-personalization", "--confirm"], ctx), /only valid for USER/);
    await expectValidationError(() => customDimensionsCommand(["create", "1", "--parameter", "plan_tier", "--scope", "SESSION"], ctx), /EVENT, USER, ITEM/);
    await expectValidationError(() => customDimensionsCommand(["create", "1", "--parameter", "plan_tier", "--description", "x".repeat(151), "--confirm"], ctx), /at most 150/);
    expect(calls).toHaveLength(0);
    const created = output(await customDimensionsCommand(["create", "1", "--parameter", "plan_tier", "--scope", "USER", "--description", "Tier", "--no-ads-personalization", "--confirm"], ctx));
    expect(calls[0]!.body).toEqual({ parameterName: "plan_tier", displayName: "plan_tier", scope: "USER", disallowAdsPersonalization: true, description: "Tier" });
    expect(created["created"]).toMatchObject({ id: "3", parameter: "plan_tier", scope: "USER", api_name: "customUser:plan_tier" });
  });

  it("custom-dimensions list/get/update/archive", async () => {
    const list = { customDimensions: [{ name: "properties/1/customDimensions/3", parameterName: "plan_tier", scope: "EVENT", displayName: "Plan", description: "d" }] };
    const { ctx, calls } = contextFor([list, list.customDimensions[0]]);
    const out = output(await customDimensionsCommand(["list", "1"], ctx));
    expect(out["custom_dimensions"]).toEqual([{ id: "3", parameter: "plan_tier", display_name: "Plan", scope: "event" }]);
    expect(JSON.stringify(out["help"])).toContain("customEvent:plan_tier");
    const one = output(await customDimensionsCommand(["get", "1", "3"], ctx));
    expect(one["custom_dimension"]).toMatchObject({ api_name: "customEvent:plan_tier", ads_personalization_allowed: true });
    await customDimensionsCommand(["update", "1", "3", "--display-name", "Plan tier", "--no-ads-personalization", "--confirm"], ctx);
    expect(calls[2]).toMatchObject({ method: "PATCH", path: "properties/1/customDimensions/3", query: { updateMask: "display_name,disallow_ads_personalization" }, body: { displayName: "Plan tier", disallowAdsPersonalization: true } });
    await customDimensionsCommand(["archive", "1", "3", "--confirm"], ctx);
    expect(calls[3]).toMatchObject({ method: "POST", path: "properties/1/customDimensions/3:archive" });
  });

  it("custom-metrics create requires display name, defaults unit STANDARD, maps aliases", async () => {
    const { ctx, calls } = contextFor([{ name: "properties/1/customMetrics/4", parameterName: "profit", displayName: "Profit" }]);
    await expectValidationError(() => customMetricsCommand(["create", "1", "--parameter", "profit"], ctx), /--display-name/);
    await expectValidationError(() => customMetricsCommand(["create", "1", "--parameter", "profit", "--display-name", "Profit", "--unit", "furlongs", "--confirm"], ctx), /--unit must be one of/);
    const created = output(await customMetricsCommand(["create", "1", "--parameter", "profit", "--display-name", "Profit", "--unit", "SECONDS", "--restricted", "revenue_data", "--confirm"], ctx));
    expect(calls[0]!.body).toEqual({ parameterName: "profit", displayName: "Profit", scope: "EVENT", measurementUnit: "SECONDS", restrictedMetricType: ["RESTRICTED_METRIC_TYPE_REVENUE_DATA"] });
    expect(created["created"]).toMatchObject({ id: "4", unit: "SECONDS", restricted: "REVENUE_DATA", api_name: "customEvent:profit" });
  });
});

describe("annotations, ads links, streams, audiences, metadata", () => {
  it("annotations create validates color/title/dates and posts to v1alpha with google.type.Date", async () => {
    const { ctx, calls } = contextFor([{ name: "properties/1/reportingDataAnnotations/5", title: "Launch", color: "GREEN" }]);
    await expectValidationError(() => annotationsCommand(["create", "1", "--title", "x", "--start", "2026-04-01", "--color", "ORANGE", "--confirm"], ctx), /PURPLE/);
    await expectValidationError(() => annotationsCommand(["create", "1", "--title", "x".repeat(61), "--start", "2026-04-01", "--confirm"], ctx), /at most 60/);
    await expectValidationError(() => annotationsCommand(["create", "1", "--title", "ok", "--start", "2026-04-08", "--end", "2026-04-01", "--confirm"], ctx), /on or after/);
    await expectValidationError(() => annotationsCommand(["create", "1", "--title", "ok", "--start", "04/01/2026", "--confirm"], ctx), /YYYY-MM-DD/);
    expect(calls).toHaveLength(0);
    const created = output(await annotationsCommand(["create", "1", "--title", "Launch", "--start", "2026-04-01", "--end", "2026-04-07", "--description", "note", "--confirm"], ctx));
    expect(calls[0]).toMatchObject({ surface: "admin", version: "v1alpha", method: "POST", path: "properties/1/reportingDataAnnotations" });
    expect(calls[0]!.body).toEqual({ title: "Launch", color: "BLUE", description: "note", annotationDateRange: { startDate: { year: 2026, month: 4, day: 1 }, endDate: { year: 2026, month: 4, day: 7 } } });
    expect(created["created"]).toMatchObject({ id: "5", title: "Launch" });
    const single = output(await annotationsCommand(["create", "1", "--title", "Day", "--start", "2026-04-01", "--confirm"], ctx));
    void single;
    expect(calls[1]!.body).toMatchObject({ annotationDate: { year: 2026, month: 4, day: 1 } });
  });

  it("annotations list formats dates and flags system-generated rows", async () => {
    const { ctx } = contextFor([
      {
        reportingDataAnnotations: [
          { name: "properties/1/reportingDataAnnotations/5", title: "Launch", color: "GREEN", annotationDateRange: { startDate: { year: 2026, month: 4, day: 1 }, endDate: { year: 2026, month: 4, day: 7 } } },
          { name: "properties/1/reportingDataAnnotations/6", title: "System", color: "ORANGE", annotationDate: { year: 2026, month: 4, day: 2 }, systemGenerated: true },
        ],
      },
    ]);
    const out = output(await annotationsCommand(["list", "1"], ctx));
    expect(out["count"]).toBe(2);
    expect(out["user_created"]).toBe(1);
    expect(out["annotations"]).toEqual([
      { id: "5", title: "Launch", dates: "2026-04-01..2026-04-07", color: "green", description: null },
      { id: "6", title: "System", dates: "2026-04-02", color: "orange", description: null },
    ]);
  });

  it("google-ads-links validate customer ids and gate writes", async () => {
    const { ctx, calls } = contextFor([{ googleAdsLinks: [{ name: "properties/1/googleAdsLinks/7", customerId: "1234567890", adsPersonalizationEnabled: true, canManageClients: false }] }, { name: "properties/1/googleAdsLinks/8" }]);
    const out = output(await googleAdsLinksCommand(["list", "1"], ctx));
    expect(out["google_ads_links"]).toEqual([{ id: "7", customer_id: "1234567890", ads_personalization: true, can_manage_clients: false }]);
    await expectValidationError(() => googleAdsLinksCommand(["create", "1", "--customer", "12", "--confirm"], ctx), /9-12 digits/);
    await expectValidationError(() => googleAdsLinksCommand(["create", "1", "--customer", "123-456-7890"], ctx), /--confirm/);
    expect(calls).toHaveLength(1);
    const created = output(await googleAdsLinksCommand(["create", "1", "--customer", "123-456-7890", "--no-ads-personalization", "--confirm"], ctx));
    expect(calls[1]!.body).toEqual({ customerId: "1234567890", adsPersonalizationEnabled: false });
    expect(created["created"]).toMatchObject({ id: "8", customer_id: "1234567890" });
    await googleAdsLinksCommand(["update", "1", "8", "--ads-personalization", "--confirm"], ctx);
    expect(calls[2]).toMatchObject({ method: "PATCH", query: { updateMask: "ads_personalization_enabled" }, body: { adsPersonalizationEnabled: true } });
  });

  it("data-streams expose measurement ids and redact Measurement Protocol secrets", async () => {
    const { ctx, calls } = contextFor([
      { dataStreams: [{ name: "properties/1/dataStreams/2", displayName: "Web", type: "WEB_DATA_STREAM", webStreamData: { measurementId: "G-XXXXXXXXXX", defaultUri: "https://example.com", firebaseAppId: "1:proj:web:abc" } }] },
      { measurementProtocolSecrets: [{ name: "properties/1/dataStreams/2/measurementProtocolSecrets/9", displayName: "cli", secretValue: "SUPERSECRETVALUE123" }] },
    ]);
    const out = output(await dataStreamsCommand(["list", "1"], ctx));
    expect(out["data_streams"]).toEqual([{ id: "2", display_name: "Web", type: "web", measurement_id: "G-XXXXXXXXXX", app_id: null }]);
    expect(JSON.stringify(out["help"])).toContain("data-streams secrets 1 2");
    const secrets = output(await dataStreamsCommand(["secrets", "1", "2"], ctx));
    expect(calls[1]).toMatchObject({ path: "properties/1/dataStreams/2/measurementProtocolSecrets" });
    expect(JSON.stringify(secrets)).not.toContain("SUPERSECRETVALUE123");
    expect(secrets["secrets"]).toEqual([{ id: "9", display_name: "cli", secret: "(redacted)" }]);
    const raw = (await dataStreamsCommand(["secrets", "1", "2", "--json"], ctx)) as string;
    expect(typeof raw).toBe("string");
    expect(raw).not.toContain("SUPERSECRETVALUE123");
    expect(raw).toContain("(redacted)");
  });

  it("audiences list/get use v1alpha and count filter clauses", async () => {
    const { ctx, calls } = contextFor([{ audiences: [{ name: "properties/1/audiences/3", displayName: "Buyers", membershipDurationDays: 30, eventTrigger: { eventName: "purchase" } }] }, { name: "properties/1/audiences/3", displayName: "Buyers", filterClauses: [{}, {}] }]);
    const out = output(await audiencesCommand(["list", "1"], ctx));
    expect(calls[0]).toMatchObject({ version: "v1alpha", path: "properties/1/audiences" });
    expect(out["audiences"]).toEqual([{ id: "3", display_name: "Buyers", description: null, membership_days: 30, event_trigger: "purchase" }]);
    const one = output(await audiencesCommand(["get", "1", "3"], ctx));
    expect(one["audience"]).toMatchObject({ id: "3", filter_clauses: 2 });
  });

  it("metadata lists custom fields by default and filtered standard fields with --all", async () => {
    const payload = {
      dimensions: [
        { apiName: "date", uiName: "Date", category: "Time" },
        { apiName: "customUser:plan_tier", uiName: "Plan tier", category: "User", customDefinition: true },
      ],
      metrics: [
        { apiName: "sessions", uiName: "Sessions", category: "Session" },
        { apiName: "customEvent:profit", uiName: "Profit", category: "Custom", customDefinition: true },
      ],
    };
    const { ctx, calls } = contextFor([payload]);
    const out = output(await metadataCommand(["1"], ctx));
    expect(calls[0]).toMatchObject({ surface: "data", version: "v1beta", path: "properties/1/metadata" });
    expect(out["standard_dimensions"]).toBe(1);
    expect(out["custom_dimensions"]).toEqual([{ api_name: "customUser:plan_tier", ui_name: "Plan tier", scope: "user" }]);
    expect(out["custom_metrics"]).toEqual([{ api_name: "customEvent:profit", ui_name: "Profit" }]);
    const all = output(await metadataCommand(["1", "--all", "--api-name", "sess"], ctx));
    expect(all["metrics"]).toEqual([{ api_name: "sessions", ui_name: "Sessions", category: "Session" }]);
    expect(all["dimensions"]).toEqual([]);
  });
});
