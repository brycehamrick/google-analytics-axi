import type { ApiSurface, ApiVersion, GaClient } from "../src/api/client.js";
import type { CommandContext } from "../src/context.js";
import type { GaConfig } from "../src/lib/env.js";
import { DEFAULT_ADMIN_API_URL, DEFAULT_DATA_API_URL, DEFAULT_TOKEN_URL } from "../src/lib/env.js";

/**
 * Test harness: a CommandContext whose client records every request and
 * replays queued payloads. No network access, ever. Placeholder identities
 * use the reserved .invalid / example.com domains.
 */

export const FAKE_TOKEN = "test-token-not-a-real-credential";

export function configFor(overrides: Partial<GaConfig> = {}): GaConfig {
  return {
    apiUrlAdmin: DEFAULT_ADMIN_API_URL,
    apiUrlData: DEFAULT_DATA_API_URL,
    tokenUrl: DEFAULT_TOKEN_URL,
    authMethod: "service-account",
    credentialSource: "GOOGLE_APPLICATION_CREDENTIALS (~/.config/gcp/test-key.json)",
    accountLabel: "sa@example.invalid",
    credentials: { type: "service-account", clientEmail: "sa@example.invalid", privateKey: "not-a-real-key" },
    scopes: ["https://www.googleapis.com/auth/analytics.readonly", "https://www.googleapis.com/auth/analytics.edit"],
    readOnly: false,
    secrets: ["not-a-real-key"],
    configDir: "/nonexistent/config",
    cacheDir: undefined,
    timeoutMs: 60_000,
    defaultProperty: "123456789",
    ...overrides,
  };
}

export interface Recorded {
  method: string;
  surface: ApiSurface;
  version: ApiVersion;
  path: string;
  query: Record<string, string | number | boolean | undefined> | undefined;
  body: unknown;
}

export interface Harness {
  ctx: CommandContext;
  calls: Recorded[];
}

export function contextFor(payloads: Array<Record<string, unknown> | null> = [{}], overrides: Partial<GaConfig> = {}): Harness {
  const calls: Recorded[] = [];
  let index = 0;
  const config = configFor(overrides);
  const client: GaClient = {
    config,
    auth: {
      getToken: async () => FAKE_TOKEN,
      invalidate: async () => undefined,
      refreshable: config.authMethod !== "access-token",
      cacheStatus: () => undefined,
    },
    request: async (method, surface, version, path, opts = {}) => {
      calls.push({ method, surface, version, path, query: opts.query, body: opts.body });
      const payload = payloads[Math.min(index++, payloads.length - 1)];
      return payload === null ? null : structuredClone(payload);
    },
  };
  return { ctx: { config, client }, calls };
}

/** Context with no credential: any request must fail before reaching here. */
export function unauthenticatedContext(): Harness {
  const config = configFor({ authMethod: "none", credentials: undefined, credentialSource: undefined, secrets: [] });
  const client: GaClient = {
    config,
    auth: { getToken: async () => FAKE_TOKEN, invalidate: async () => undefined, refreshable: true, cacheStatus: () => undefined },
    request: async () => {
      throw new Error("unauthenticated context must not reach the network");
    },
  };
  return { ctx: { config, client }, calls: [] };
}

export function codeOf(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : undefined;
}

/** Sample payloads shaped like Google's responses (placeholder ids only). */
export const SAMPLE_SUMMARY = {
  accountSummaries: [
    {
      name: "accountSummaries/111",
      displayName: "Example Shops",
      account: { name: "accounts/111", displayName: "Example Shops", regionCode: "US" },
      propertySummaries: [
        { property: "properties/123456789", displayName: "Web", propertyType: "PROPERTY_TYPE_ORDINARY", parent: "accounts/111" },
        { property: "properties/987654321", displayName: "App", propertyType: "PROPERTY_TYPE_ORDINARY", parent: "accounts/111" },
      ],
    },
    {
      name: "accountSummaries/222",
      displayName: "Other Account",
      account: { name: "accounts/222", displayName: "Other Account" },
      propertySummaries: [{ property: "properties/555555555", displayName: "Blog", propertyType: "PROPERTY_TYPE_ORDINARY", parent: "accounts/222" }],
    },
  ],
};

export const SAMPLE_KEY_EVENTS = {
  keyEvents: [
    { name: "properties/123456789/keyEvents/1", eventName: "purchase", countingMethod: "ONCE_PER_EVENT", custom: false, deletable: false, defaultValue: { numericValue: 9.99, currencyCode: "USD" } },
    { name: "properties/123456789/keyEvents/2", eventName: "signup", countingMethod: "ONCE_PER_SESSION", custom: true, deletable: true },
  ],
};

export const SAMPLE_REPORT = {
  dimensionHeaders: [{ name: "date" }, { name: "country" }],
  metricHeaders: [{ name: "sessions", type: "TYPE_INTEGER" }, { name: "activeUsers", type: "TYPE_INTEGER" }],
  rows: [
    { dimensionValues: [{ value: "2026-12-20" }, { value: "US" }], metricValues: [{ value: "120" }, { value: "80" }] },
    { dimensionValues: [{ value: "2026-12-20" }, { value: "GB" }], metricValues: [{ value: "30" }, { value: "25" }] },
  ],
  totals: [{ dimensionValues: [{ value: "date_range_0" }], metricValues: [{ value: "150" }, { value: "105" }] }],
  rowCount: 2,
  metadata: {},
  kind: "analyticsData#runReport",
};
