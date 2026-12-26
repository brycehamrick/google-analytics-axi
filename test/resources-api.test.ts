import { describe, expect, it } from "vitest";
import { AxiError } from "axi-sdk-js";
import { resourcesCommand } from "../src/commands/resources";
import { apiCommand, curatedForPath, isReadLike, splitApiPath } from "../src/commands/api";
import { CATALOG } from "../src/api/catalog";
import { codeOf, contextFor } from "./helpers";

function out(result: unknown): Record<string, unknown> {
  expect(typeof result).toBe("object");
  return result as Record<string, unknown>;
}

describe("resources", () => {
  it("the catalog covers all 248 methods with revisions and curated commands", () => {
    expect(CATALOG).toHaveLength(248);
    expect(CATALOG.filter((entry) => entry.api === "admin" && entry.version === "v1beta")).toHaveLength(55);
    expect(CATALOG.filter((entry) => entry.api === "admin" && entry.version === "v1alpha")).toHaveLength(166);
    expect(CATALOG.filter((entry) => entry.api === "data" && entry.version === "v1beta")).toHaveLength(11);
    expect(CATALOG.filter((entry) => entry.api === "data" && entry.version === "v1alpha")).toHaveLength(16);
    const curated = CATALOG.filter((entry) => entry.curated);
    expect(curated.length).toBeGreaterThanOrEqual(40);
    for (const entry of CATALOG) {
      expect(entry.id).toMatch(/^analytics(admin|data)\./);
      expect(entry.path).toMatch(/^\/v1(beta|alpha)\//);
      expect(entry.scopes.length).toBeGreaterThan(0);
      expect(entry.description.length).toBeGreaterThan(0);
    }
  });

  it("curated commands attach to the version the command calls", () => {
    const keList = CATALOG.filter((entry) => entry.id === "analyticsadmin.properties.keyEvents.list");
    expect(keList.find((entry) => entry.version === "v1beta")!.curated).toBe("key-events list <property>");
    expect(keList.find((entry) => entry.version === "v1alpha")!.curated).toBeUndefined();
    expect(CATALOG.find((entry) => entry.id === "analyticsdata.properties.runReport" && entry.version === "v1alpha")!.curated).toContain("reports conversions");
    expect(CATALOG.find((entry) => entry.id === "analyticsadmin.properties.reportingDataAnnotations.list")!.version).toBe("v1alpha");
  });

  it("overview groups resources across versions and narrows by text, api, version and --curated", async () => {
    const overview = out(await resourcesCommand([]));
    expect(overview["methods"]).toBe(248);
    expect(overview["resources"]).toBeGreaterThan(30);
    const rows = overview["catalog"] as Array<Record<string, unknown>>;
    expect(rows.find((row) => row["resource"] === "properties.keyEvents")).toEqual({ resource: "properties.keyEvents", methods: 10, versions: "v1alpha,v1beta", curated: 5 });
    const data = out(await resourcesCommand(["--api", "data"]));
    expect(data["methods"]).toBe(27);
    const curated = out(await resourcesCommand(["--curated", "--api", "admin", "--version", "v1alpha"]));
    expect(curated["methods"]).toBe(7);
    const none = out(await resourcesCommand(["zzzz"]));
    expect(String(none["result"])).toContain("0 resources match");
    let caught: unknown;
    try {
      await resourcesCommand(["--api", "search"]);
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe("VALIDATION_ERROR");
  });

  it("resources <name> lists methods with the exact command; --method shows request fields", async () => {
    const keyEvents = out(await resourcesCommand(["keyEvents"]));
    expect(keyEvents["count"]).toBe(10);
    const methods = keyEvents["methods"] as Array<Record<string, unknown>>;
    expect(methods.find((m) => m["version"] === "v1beta" && m["method"] === "list")).toMatchObject({ http: "GET", path: "/v1beta/properties/{propertiesId}/keyEvents", command: "google-analytics-axi key-events list <property>" });
    expect(methods.find((m) => m["version"] === "v1alpha" && m["method"] === "create")!["command"]).toBe("google-analytics-axi api post admin/v1alpha/properties/<propertiesId>/keyEvents");

    const method = out(await resourcesCommand(["--method", "analyticsadmin.properties.audiences.create"]));
    expect(method["command"]).toBe("google-analytics-axi api post admin/v1alpha/properties/<propertiesId>/audiences");
    const m = method["method"] as Record<string, unknown>;
    expect(m["scopes"]).toEqual(["analytics.edit"]);
    expect(m["request_fields"]).toContain("displayName");
    expect(m["parameters"]).toEqual(["path! parent"]);

    const json = (await resourcesCommand(["--method", "analyticsdata.properties.runFunnelReport", "--json"])) as string;
    expect(JSON.parse(json).id).toBe("analyticsdata.properties.runFunnelReport");

    let caught: unknown;
    try {
      await resourcesCommand(["--method", "nope.nope"]);
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe("VALIDATION_ERROR");
  });
});

describe("api escape hatch", () => {
  it("splits admin|data/<version>/<path> and fails loud otherwise", () => {
    expect(splitApiPath("admin/v1beta/accountSummaries")).toEqual({ surface: "admin", version: "v1beta", path: "accountSummaries" });
    expect(splitApiPath("/data/v1alpha/properties/1:runFunnelReport")).toEqual({ surface: "data", version: "v1alpha", path: "properties/1:runFunnelReport" });
    for (const bad of ["accountSummaries", "admin/accountSummaries", "admin/v1/x", "data/v1beta/", "search/v1beta/x"]) {
      let caught: unknown;
      try {
        splitApiPath(bad);
      } catch (e) {
        caught = e;
      }
      expect(codeOf(caught), bad).toBe("VALIDATION_ERROR");
    }
  });

  it("read-like verbs are POSTs without side effects", () => {
    expect(isReadLike("properties/1:runReport")).toBe(true);
    expect(isReadLike("properties/1:batchRunReports")).toBe(true);
    expect(isReadLike("accounts/1:searchChangeHistoryEvents")).toBe(true);
    expect(isReadLike("properties/1/audienceExports/2:query")).toBe(true);
    expect(isReadLike("properties/1/dataStreams")).toBe(false);
    expect(isReadLike("properties/1/keyEvents/2:archive")).toBe(false);
  });

  it("curatedForPath recognises ids in place of placeholders", () => {
    expect(curatedForPath("GET", "admin", "v1beta", "properties/123456789/keyEvents")).toBe("key-events list <property>");
    expect(curatedForPath("POST", "admin", "v1alpha", "properties/1/reportingDataAnnotations")).toContain("annotations create");
    expect(curatedForPath("GET", "admin", "v1beta", "accountSummaries")).toBe("accounts");
    expect(curatedForPath("GET", "admin", "v1alpha", "properties/1/keyEvents")).toBeUndefined();
    expect(curatedForPath("GET", "admin", "v1beta", "properties/1/accessBindings")).toBeUndefined();
  });

  it("api get is read-only; writes need --confirm and are refused under GA_READ_ONLY; read-like posts skip the gate", async () => {
    const { ctx, calls } = contextFor([{ items: [] }, {}, null]);
    const result = out(await apiCommand(["get", "admin/v1beta/accountSummaries", "--query", "pageSize=10,filter=x"], ctx));
    expect(calls[0]).toMatchObject({ method: "GET", surface: "admin", version: "v1beta", path: "accountSummaries", query: { pageSize: "10", filter: "x" } });
    expect(result["request"]).toBe("GET admin/v1beta/accountSummaries");
    expect(result["response"]).toEqual({ items: [] });
    expect(JSON.stringify(result["help"])).toContain("Prefer the first-class command: `google-analytics-axi accounts`");

    let caught: unknown;
    try {
      await apiCommand(["post", "admin/v1beta/properties/1/keyEvents", "--body", '{"eventName":"purchase"}'], ctx);
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe("VALIDATION_ERROR");
    expect((caught as AxiError).message).toContain("--confirm");
    expect((caught as AxiError).suggestions.join(" ")).toContain("Would POST admin/v1beta/properties/1/keyEvents");
    expect(calls).toHaveLength(1);

    try {
      await apiCommand(["post", "admin/v1beta/properties/1/keyEvents", "--body", "{}"], ctx);
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe("VALIDATION_ERROR");
    try {
      await apiCommand(["patch", "admin/v1beta/properties/1"], ctx);
    } catch (e) {
      caught = e;
    }
    expect((caught as AxiError).message).toContain("requires --body");
    try {
      await apiCommand(["get", "admin/v1beta/x", "--query", "bad"], ctx);
    } catch (e) {
      caught = e;
    }
    expect((caught as AxiError).message).toContain("key=value");
    expect(calls).toHaveLength(1);

    const ro = contextFor([{}], { readOnly: true });
    try {
      await apiCommand(["delete", "admin/v1beta/properties/1/firebaseLinks/2", "--confirm"], ro.ctx);
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe("VALIDATION_ERROR");
    expect((caught as AxiError).message).toContain("GA_READ_ONLY");
    expect(ro.calls).toHaveLength(0);

    // Read-like POST: no --confirm needed, body required.
    await apiCommand(["post", "data/v1beta/properties/1:runReport", "--body", '{"metrics":[{"name":"sessions"}]}'], ctx);
    expect(calls[1]).toMatchObject({ method: "POST", surface: "data", path: "properties/1:runReport" });
    const deleted = out(await apiCommand(["delete", "admin/v1beta/properties/1/firebaseLinks/2", "--confirm"], ctx));
    expect(calls[2]).toMatchObject({ method: "DELETE", path: "properties/1/firebaseLinks/2" });
    expect(deleted["response"]).toEqual({ result: "empty response" });
    const raw = (await apiCommand(["get", "admin/v1beta/accountSummaries", "--json"], ctx)) as string;
    expect(JSON.parse(raw)).toEqual({});
  });

  it("api with no method prints help and an unknown method fails loud", async () => {
    const { ctx } = contextFor([{}]);
    const help = await apiCommand([], ctx);
    expect(String((help as { help_text: string }).help_text)).toContain("api get <admin|data>");
    let caught: unknown;
    try {
      await apiCommand(["put", "admin/v1beta/x"], ctx);
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe("VALIDATION_ERROR");
  });
});
