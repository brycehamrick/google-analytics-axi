# google-analytics-axi

AXI-compliant CLI for Google Analytics (GA4) - accounts, properties, key events,
custom dimensions and metrics, annotations, Google Ads links, data streams and
audiences over the **Admin API**, plus core, realtime, funnel, conversions and
pivot reports over the **Data API**, with token-efficient TOON output.

It is a complete port of [google-analytics-mcp](https://github.com/googleanalytics/google-analytics-mcp)
(all 13 tools map to commands) that exposes **every endpoint of both APIs**
(248 methods across Admin v1beta/v1alpha and Data v1beta/v1alpha) through an
offline catalog (`resources`) and a raw escape hatch (`api`). Follows the
[AXI principles](https://axi.md/).

```
$ npx -y google-analytics-axi@latest reports run 123456789 --dimensions date --metrics sessions,activeUsers --limit 3
property: 123456789
date_ranges[1]: 6daysAgo..today
dimensions[1]: date
metrics[2]: sessions,activeUsers
row_count: 7
rows_returned: 3
rows[3]{date,sessions,activeUsers}:
  2026-12-20,1234,567
  2026-12-21,1198,540
  2026-12-22,1302,601
totals[1]{sessions,activeUsers}:
  9000,4100
help[2]: Run `google-analytics-axi reports run 123456789 ...` with other --dimensions / --metrics to slice differently,...
```

## Install

Run on demand (no install):

```sh
npx -y google-analytics-axi@latest accounts
```

Or install globally: `npm i -g google-analytics-axi`.

Install the agent skill so your agent knows when to reach for the CLI:

```sh
npx -y skills@latest add brycehamrick/google-analytics-axi --skill google-analytics-axi -g
```

Optional ambient context (the home dashboard at the start of every Claude Code /
Codex / OpenCode session): `google-analytics-axi setup hooks`.

## Authentication

Checked in this order; set one and go. Nothing is ever prompted for, and
credentials never reach stdout.

| Method | How | Notes |
| --- | --- | --- |
| **Service account key** (simplest) | `export GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json` | Enable the [Admin](https://console.cloud.google.com/apis/library/analyticsadmin.googleapis.com) and [Data](https://console.cloud.google.com/apis/library/analyticsdata.googleapis.com) APIs in the key's project, then add the service account email as a user on the Google Analytics account (Admin > Account users). Editor role for writes. |
| Your Google account via gcloud | `gcloud auth application-default login --scopes=https://www.googleapis.com/auth/analytics.readonly,https://www.googleapis.com/auth/analytics.edit` | The ADC file is found automatically. |
| Google sign-in in the browser | `export GOOGLE_OAUTH_CLIENT_ID=... GOOGLE_OAUTH_CLIENT_SECRET=...` then `google-analytics-axi auth login` | Loopback OAuth (Desktop app client). The refresh token is cached at `~/.config/google-analytics-axi/credentials.json` (0600). |
| Pre-minted token | `export GA_ACCESS_TOKEN=$(gcloud auth print-access-token --scopes=https://www.googleapis.com/auth/analytics.readonly)` | Mirrors the MCP server's per-request Bearer mode; expires after an hour. |
| Metadata server (GCE/GKE/Cloud Run) | `export GA_USE_METADATA=true` | Opt-in so laptops never wait on DNS. |

Scopes default to `analytics.readonly` + `analytics.edit`. `GA_READ_ONLY=true`
narrows to readonly and refuses every write locally (the MCP server's
`--allow-write` default, inverted into an explicit switch). `GA_SCOPES`
overrides for the few endpoints that need more (`accessBindings` require
`analytics.manage.users`). Tokens are cached under
`~/.cache/google-analytics-axi` because a CLI is a new process per call.

Workload identity federation files (`type: external_account`) are not
supported; mint a token with `gcloud` or use the metadata server.

See [docs/authentication.md](docs/authentication.md) for the full contract and
the mapping to the MCP server's authentication modes.

## Quick start

```sh
export GOOGLE_APPLICATION_CREDENTIALS=~/.config/gcp/analytics-sa.json
export GA_PROPERTY=123456789            # default property, so <property> can be omitted

google-analytics-axi                      # live home view: auth, accounts, properties, next steps
google-analytics-axi accounts             # every account with its properties
google-analytics-axi properties get       # time zone, currency, data retention, stream + key event counts
google-analytics-axi key-events list      # key events (formerly conversions)
google-analytics-axi custom-dimensions list
google-analytics-axi metadata             # custom dimensions/metrics available to this property
google-analytics-axi reports run --dimensions date,country --metrics sessions,activeUsers --date-range 30d
google-analytics-axi reports realtime --dimensions country --metrics activeUsers
google-analytics-axi reports funnel --step session_start --step view_item --step purchase --breakdown deviceCategory
google-analytics-axi reports conversions --dimensions campaignName --metrics advertiserAdCost,returnOnAdSpendByInteractionDate --attribution DATA_DRIVEN
google-analytics-axi auth status
```

## Commands

| Command | What |
| --- | --- |
| `accounts` · `accounts get <account>` · `accounts properties <account>` | Account summaries and properties (Admin `accountSummaries`) |
| `properties list --account <id>` · `properties get <property>` · `create` · `update` · `delete` | GA4 properties; `get` pre-computes data retention, stream count/types and key event count |
| `key-events list|get|create|update|delete` | Key events (formerly conversions) |
| `custom-dimensions list|get|create|update|archive` | Event / user / item-scoped custom dimensions |
| `custom-metrics list|get|create|update|archive` | Custom metrics |
| `annotations list|get|create|update|delete` | Reporting annotations (Admin v1alpha) |
| `google-ads-links list|create|update|delete` (alias `ads-links`) | Google Ads links |
| `data-streams list|get|secrets` | Web/app streams, measurement ids, Measurement Protocol secret names (values redacted) |
| `audiences list|get` | Audiences (Admin v1alpha) |
| `metadata <property> [--all] [--api-name <p>] [--category <c>]` | Custom dimensions/metrics by default; every field with `--all` |
| `reports run` · `realtime` · `pivot` · `funnel` · `conversions` · `compatibility` · `quota` | Data API reports (alias `report`) |
| `resources [text]` · `resources --method <id>` · `resources --curated` | Every Admin/Data API method, offline, with the exact command |
| `api get|post|patch|delete <admin|data>/<v1beta|v1alpha>/<path>` | Raw REST escape hatch for all 248 endpoints |
| `auth status|login|logout` | Credential in use; Google sign-in; revoke |
| `setup hooks|status|remove` | Ambient session context |

### Reports grammar

```sh
google-analytics-axi reports run <property> \
  --dimensions pagePath,country \
  --metrics screenPageViews,sessions,conversions \
  --date-range 30d --compare \
  --where 'country=US' --where 'sessions>100' --where 'pagePath=^/blog' \
  --order-by screenPageViews desc --limit 10 --offset 0 --quota
```

- `--date-range` (repeatable, default `7d`): `7d` `30d` `90d` (GA UI "last N
  days" = `(N-1)daysAgo..today`), `yesterday`, `today`, `2026-04-01`,
  `2026-04-01..2026-04-30`, `30daysAgo..yesterday`, `name=spec`. `--compare`
  appends the preceding period of equal length (`current` / `previous`).
- `--where` (repeatable, ANDed): `field=value` (string or number, `"123"` forces
  string), `!=`, `=~` contains, `=^` begins with, `=$` ends with, `>` `>=` `<`
  `<=`, `=N..M` between, `=[a,b,c]` in-list, `=@empty` / `!=@empty`. A field
  in `--metrics` becomes a `metricFilter`, anything else a `dimensionFilter`;
  unknown fields fail locally. `--dimension-filter` / `--metric-filter` take raw
  `FilterExpression` JSON and are ANDed with `--where`.
- `--order-by <field>[ asc|desc]` (repeatable; `-<field>` via `--order-by=-<field>`);
  default: first metric descending; `none` disables.
- `--limit` default 25 (max 250000), `--offset` to page; `row_count` is the
  total and `help[]` carries the paging hint. `--currency USD`, `--quota`,
  `--segments <json>`, `--json` for the raw response.
- `reports conversions` accepts only the documented conversion dimensions and
  metrics and adds `--attribution DATA_DRIVEN|LAST_CLICK` and
  `--conversion-actions <ids>`.
- `reports realtime` takes `--minutes <1-30>` or `--minute-ranges <json>`.
- `reports funnel` takes `--step <event>` (repeatable) or `--steps <json>`,
  `--breakdown <dim>`, `--next-action <dim>`.

## Full endpoint exposure

`google-analytics-axi resources` lists every resource of both APIs with the
exact command; `resources <name>` shows its methods; `resources --method <id>`
prints the request body fields and parameters. Anything without a first-class
command is one call away:

```sh
google-analytics-axi api get admin/v1beta/properties/123456789/dataRetentionSettings
google-analytics-axi api get admin/v1alpha/accounts/123456/accessBindings --query page_size=50
google-analytics-axi api post admin/v1alpha/properties/123456789/audiences --body '{"displayName":"Buyers","membershipDurationDays":30,"filterClauses":[...]}' --confirm
google-analytics-axi api post data/v1beta/properties/123456789:batchRunReports --body '{"requests":[...]}'
```

[docs/API-COVERAGE.md](docs/API-COVERAGE.md) is the generated table of all 248
methods (Admin v1beta 55, v1alpha 166; Data v1beta 11, v1alpha 16) with scope,
path and command. Read-like verbs (`:runReport`, `:checkCompatibility`, ...)
post without `--confirm`; every other non-GET does.

## google-analytics-mcp parity

| MCP tool | Command |
| --- | --- |
| `get_account_summaries` | `accounts` |
| `get_property_details` | `properties get <property>` |
| `list_google_ads_links` | `google-ads-links list <property>` |
| `list_property_annotations` / `create_property_annotation` | `annotations list` / `annotations create ... --confirm` |
| `list_key_events` / `create_key_event` | `key-events list` / `key-events create --event <name> --confirm` |
| `create_custom_dimension` | `custom-dimensions create --parameter <name> --confirm` |
| `get_custom_dimensions_and_metrics` | `metadata <property>` |
| `run_report` / `run_realtime_report` / `run_funnel_report` / `run_conversions_report` | `reports run` / `realtime` / `funnel` / `conversions` |

Same validation rules (name patterns and lengths, counting methods, annotation
colors with ORANGE reserved), same authentication surfaces, and `--confirm` +
`GA_READ_ONLY` in place of the server-wide `--allow-write` flag.

## Conventions

- TOON output by default; `--json` is the raw API response.
- 3-5 fields per list row; `--fields a,b` adds columns; `--all` fetches every page.
- Definitive empty states (`0 rows matched`), pre-computed totals, sampling
  percentage, funnel completion/drop-off rates, quota rollups.
- Every mutation requires `--confirm`, checked after flag validation and before
  any network call; `GA_READ_ONLY` refuses it outright.
- Exit codes: 0 success, 2 usage/validation/missing `--confirm`, 1 runtime,
  auth or API failure. Errors go to stdout as `error` / `code` / `help[]`.
- Property ids are bare numbers (or `properties/<id>`); `GA_PROPERTY` sets a default.
- Measurement Protocol secrets and tokens are never printed.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `GOOGLE_APPLICATION_CREDENTIALS` | Service account key JSON or gcloud user credentials file |
| `GA_ACCESS_TOKEN` | Pre-minted OAuth token (takes precedence) |
| `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` | Desktop OAuth client for `auth login` |
| `GA_USE_METADATA` / `GCE_METADATA_HOST` | Metadata server on GCE/GKE/Cloud Run |
| `GA_PROPERTY` | Default property id |
| `GA_READ_ONLY` | `true`: readonly scope, refuse writes |
| `GA_SCOPES` | Override the requested OAuth scopes |
| `GA_ADMIN_API_URL` / `GA_DATA_API_URL` / `GA_OAUTH_TOKEN_URL` | Endpoint overrides (HTTPS only) |
| `GA_TIMEOUT_MS` | Per-request timeout (default 60000) |
| `GA_CACHE_DIR` | Token cache dir; `off` disables |
| `GA_CONFIG_DIR` | Where `auth login` stores its token |

Copy [.env.example](.env.example) for a commented template.

## Security and privacy

No credentials, property ids or account data are written to the repo, tests,
docs or examples. Tests run with no credentials and never touch the network;
the OAuth login test uses a generated key and an isolated loopback server.
`.gitleaks.toml` and `scripts/scan-secrets.mjs` guard the tree.

## Development

```
npm install
npm run build          # tsc -> dist/ (committed; rebuild after src/ changes)
npm test               # builds, then vitest (112 tests, no credentials)
npm run typecheck
npm run catalog:generate   # refresh src/api/catalog.ts + docs/API-COVERAGE.md from Google's discovery docs
npm run catalog:check      # offline drift gate
npm run skill:check        # skills/google-analytics-axi/SKILL.md drift gate
npm run secrets:scan
```

Layout: `bin/` entrypoint, `src/lib/` (args, env, auth guards, dates, where,
report shaping, validation), `src/api/` (the only place `fetch` lives: client,
token provider, OAuth login, generated catalog), `src/commands/` (one file per
family), `skills/google-analytics-axi/`, `docs/`, `catalog-contribution/`.

## Contributing to the AXI catalog

The entry and runbook for listing this CLI on [axi.md](https://axi.md/) live in
[catalog-contribution/](catalog-contribution/). Not submitted yet.

## License

MIT
