import { asRecordArray, asString, compact } from "../lib/coerce.js";
import { redact } from "../lib/env.js";
import { requireAuth } from "../lib/auth.js";
import { BIN } from "./shared.js";
export const COMMANDS_LINE = "accounts properties key-events custom-dimensions custom-metrics annotations google-ads-links data-streams audiences metadata reports resources api auth setup";
/**
 * AXI principles 7, 8, 9: the no-argument home view is live content, not
 * help. Unauthenticated runs make zero network calls; authenticated runs make
 * exactly one cheap call (account summaries) and degrade gracefully when it
 * fails.
 */
export async function homeCommand(_args, ctx) {
    const config = ctx.config;
    const method = config.authMethod;
    const out = {
        auth: method,
        scopes: config.scopes.map((scope) => scope.replace("https://www.googleapis.com/auth/", "")),
        ...(config.readOnly ? { read_only: true } : {}),
        ...(config.defaultProperty ? { default_property: config.defaultProperty } : {}),
    };
    if (method === "none") {
        out["setup"] = [
            "export GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json (service account key; add the service account as a user on the GA account)",
            "or export GA_ACCESS_TOKEN=$(gcloud auth print-access-token --scopes=https://www.googleapis.com/auth/analytics.readonly)",
            "or google-analytics-axi auth login with GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET",
        ];
        out["commands"] = COMMANDS_LINE;
        out["help"] = [
            "Run `google-analytics-axi --help` for the command list",
            "Run `google-analytics-axi auth status` to see which credential would be used",
            "Run `google-analytics-axi setup hooks` for ambient context in every session",
        ];
        return out;
    }
    out["credential"] = config.credentialSource ?? method;
    try {
        requireAuth(ctx, `${BIN}`);
        const payload = await ctx.client.request("GET", "admin", "v1beta", "accountSummaries", {
            query: { pageSize: 200 },
            timeoutMs: 10_000,
        });
        const summaries = asRecordArray(payload?.["accountSummaries"]);
        const properties = summaries.flatMap((summary) => asRecordArray(summary["propertySummaries"]).map((property) => ({
            id: asString(property["property"])?.replace(/^properties\//, "") ?? null,
            name: asString(property["displayName"]) ?? null,
            account: asString(summary["displayName"]) ?? null,
        })));
        out["accounts"] = `${summaries.length} account${summaries.length === 1 ? "" : "s"}, ${properties.length} propert${properties.length === 1 ? "y" : "ies"}`;
        const shown = properties.slice(0, 5).map((property) => compact(property));
        out["properties"] = shown;
        if (properties.length > 5) {
            out["properties_note"] = `${properties.length - 5} more - run \`google-analytics-axi accounts\``;
        }
        const property = config.defaultProperty?.replace(/^properties\//, "") ?? (properties[0]?.id ?? undefined);
        out["help"] = property
            ? [
                `Run \`google-analytics-axi reports run ${property} --dimensions date --metrics sessions,activeUsers\` for a 7-day trend`,
                `Run \`google-analytics-axi metadata ${property}\` for valid dimensions and metrics`,
                `Run \`google-analytics-axi properties get ${property}\` for property configuration`,
                "Run `google-analytics-axi resources` to see every endpoint this CLI exposes",
            ]
            : ["Run `google-analytics-axi accounts` to check access - no properties were visible"];
    }
    catch (error) {
        out["accounts"] = `unavailable (run \`google-analytics-axi accounts\` to see the error)`;
        out["accounts_error"] = redact(error instanceof Error ? error.message : String(error), config.secrets).slice(0, 160);
        out["help"] = ["Run `google-analytics-axi auth status` to check the credential", "Run `google-analytics-axi accounts` for the full error"];
    }
    out["commands"] = COMMANDS_LINE;
    return out;
}
