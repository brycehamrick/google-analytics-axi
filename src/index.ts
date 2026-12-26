import { runAxiCli } from "axi-sdk-js";
import type { AxiRenderable } from "./lib/output.js";
import { VERSION } from "./version.js";
import { getCommandContext, type CommandContext } from "./context.js";
import { DEFAULT_ADMIN_API_URL, DEFAULT_DATA_API_URL, ENV_KEYS } from "./lib/env.js";
import { homeCommand } from "./commands/home.js";
import { accountsCommand, ACCOUNTS_HELP } from "./commands/accounts.js";
import { propertiesCommand, PROPERTIES_HELP } from "./commands/properties.js";
import { keyEventsCommand, KEY_EVENTS_HELP } from "./commands/key-events.js";
import { customDimensionsCommand, CUSTOM_DIMENSIONS_HELP } from "./commands/custom-dimensions.js";
import { customMetricsCommand, CUSTOM_METRICS_HELP } from "./commands/custom-metrics.js";
import { annotationsCommand, ANNOTATIONS_HELP } from "./commands/annotations.js";
import { googleAdsLinksCommand, GOOGLE_ADS_LINKS_HELP } from "./commands/google-ads-links.js";
import { dataStreamsCommand, DATA_STREAMS_HELP } from "./commands/data-streams.js";
import { audiencesCommand, AUDIENCES_HELP } from "./commands/audiences.js";
import { metadataCommand, METADATA_HELP } from "./commands/metadata.js";
import { reportsCommand, REPORTS_HELP } from "./commands/reports.js";
import { resourcesCommand, RESOURCES_HELP } from "./commands/resources.js";
import { apiCommand, API_HELP } from "./commands/api.js";
import { authCommand, AUTH_HELP } from "./commands/auth.js";
import { setupCommand, SETUP_HELP } from "./commands/setup.js";

export const DESCRIPTION =
  "Google Analytics for agents - accounts, properties, key events, custom dimensions and metrics, annotations, data streams and Google Ads links, plus core, realtime, funnel, conversions and pivot reports over the Admin and Data APIs";

/** Every top-level command word the CLI registers (used by the skill drift check). */
export const COMMAND_NAMES = [
  "accounts",
  "properties",
  "key-events",
  "custom-dimensions",
  "custom-metrics",
  "annotations",
  "google-ads-links",
  "ads-links",
  "data-streams",
  "audiences",
  "metadata",
  "reports",
  "report",
  "resources",
  "api",
  "auth",
  "setup",
] as const;

const AUTH_LINES = `auth (checked in this order): ${ENV_KEYS.accessToken} (pre-minted token),
${ENV_KEYS.credentials} (service account key or gcloud user credentials; simplest:
a service account JSON key with the service account added as a GA user), the
gcloud application-default file, \`auth login\` (Google sign-in; refresh token
cached 0600), or GA_USE_METADATA=true on GCE/GKE/Cloud Run. Scopes default to
analytics.readonly + analytics.edit; GA_READ_ONLY=true narrows to readonly and
refuses every write locally. Tokens are cached under ~/.cache/google-analytics-axi.
${ENV_KEYS.property} sets a default property so <property> can be omitted.`;

export const TOP_LEVEL_HELP = `google-analytics-axi - ${DESCRIPTION}

commands:
  accounts ...             accounts and their properties (Admin API account summaries)
  properties ...           GA4 properties: list, get (streams + key events), create, update, delete
  key-events ...           key events (formerly conversions): list, get, create, update, delete
  custom-dimensions ...    custom dimensions: list, get, create, update, archive
  custom-metrics ...       custom metrics: list, get, create, update, archive
  annotations ...          reporting annotations (Admin v1alpha): list, get, create, update, delete
  google-ads-links ...     Google Ads links: list, create, update, delete (alias: ads-links)
  data-streams ...         data streams: list, get, secrets (Measurement Protocol)
  audiences ...            audiences (Admin v1alpha): list, get
  metadata <property>      custom dimensions/metrics of a property (--all for every field)
  reports ...              run, realtime, pivot, funnel, conversions, compatibility, quota
  resources [text]         every Admin/Data API method (offline) and the command that calls it
  api <m> <api>/<v>/<path> raw REST escape hatch for all 248 endpoints (writes need --confirm)
  auth status|login|logout credential in use; Google sign-in; revoke
  setup hooks|status|remove install ambient session context

global flags: --help, -v/--version, update (self-update)

${AUTH_LINES}

API bases (HTTPS only, overridable): ${ENV_KEYS.adminApiUrl}=${DEFAULT_ADMIN_API_URL},
${ENV_KEYS.dataApiUrl}=${DEFAULT_DATA_API_URL}. Every write requires --confirm.
Port of google-analytics-mcp: all 13 tools map to commands (docs/API-COVERAGE.md).

run \`google-analytics-axi <command> --help\` for a command reference.`;

interface HelpEntry {
  help: string;
}

const COMMAND_HELP: Record<string, HelpEntry> = {
  accounts: { help: ACCOUNTS_HELP },
  properties: { help: PROPERTIES_HELP },
  "key-events": { help: KEY_EVENTS_HELP },
  "custom-dimensions": { help: CUSTOM_DIMENSIONS_HELP },
  "custom-metrics": { help: CUSTOM_METRICS_HELP },
  annotations: { help: ANNOTATIONS_HELP },
  "google-ads-links": { help: GOOGLE_ADS_LINKS_HELP },
  "ads-links": { help: GOOGLE_ADS_LINKS_HELP },
  "data-streams": { help: DATA_STREAMS_HELP },
  audiences: { help: AUDIENCES_HELP },
  metadata: { help: METADATA_HELP },
  reports: { help: REPORTS_HELP },
  report: { help: REPORTS_HELP },
  resources: { help: RESOURCES_HELP },
  api: { help: API_HELP },
  auth: { help: AUTH_HELP },
  setup: { help: SETUP_HELP },
};

type Command = (args: string[], ctx: CommandContext) => Promise<AxiRenderable> | AxiRenderable;

function withContext(command: Command): (args: string[]) => Promise<AxiRenderable> {
  return async (args: string[]) => command(args, getCommandContext());
}

export async function main(): Promise<void> {
  await runAxiCli({
    description: DESCRIPTION,
    version: VERSION,
    topLevelHelp: TOP_LEVEL_HELP,
    getCommandHelp: (command: string) => COMMAND_HELP[command]?.help ?? null,
    home: withContext(homeCommand),
    commands: {
      accounts: withContext(accountsCommand),
      properties: withContext(propertiesCommand),
      "key-events": withContext(keyEventsCommand),
      "custom-dimensions": withContext(customDimensionsCommand),
      "custom-metrics": withContext(customMetricsCommand),
      annotations: withContext(annotationsCommand),
      "google-ads-links": withContext(googleAdsLinksCommand),
      "ads-links": withContext(googleAdsLinksCommand),
      "data-streams": withContext(dataStreamsCommand),
      audiences: withContext(audiencesCommand),
      metadata: withContext(metadataCommand),
      reports: withContext(reportsCommand),
      report: withContext(reportsCommand),
      resources: (args: string[]) => resourcesCommand(args),
      api: withContext(apiCommand),
      auth: withContext(authCommand),
      setup: (args: string[]) => setupCommand(args),
    },
  });
}

// Direct execution (node dist/index.js) instead of the bin wrapper.
if (process.argv[1]?.endsWith("index.js")) {
  await main();
}
