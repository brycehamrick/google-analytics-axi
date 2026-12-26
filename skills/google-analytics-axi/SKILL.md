---
name: google-analytics-axi
description: "Use google-analytics-axi for Google Analytics (GA4) tasks - listing accounts and properties, inspecting and creating key events, custom dimensions, custom metrics and annotations, linking Google Ads, browsing data streams and audiences, and running core, realtime, funnel, conversions and pivot reports with filters and date comparisons - instead of calling the Google Analytics Admin or Data REST APIs, the google-analytics-mcp server, or hand-writing client scripts."
---

# google-analytics-axi

Agent-ergonomic CLI over the Google Analytics Admin API and Data API. TOON
output, pre-computed totals and completion rates, truncation with `--full`,
structured errors, and `help[]` next steps on every result. It is a complete
port of google-analytics-mcp (all 13 tools map to commands) and exposes every
endpoint of both APIs (248 methods) through `resources` and `api`.

## When to use

- See what this credential can access → `google-analytics-axi accounts` (every
  account with its properties), `google-analytics-axi accounts properties <account>`
- Property configuration → `google-analytics-axi properties get <property>`
  (time zone, currency, data retention, stream and key event counts),
  `google-analytics-axi properties list --account <account>`
- Key events (formerly conversions) → `google-analytics-axi key-events list <property>`,
  `google-analytics-axi key-events create <property> --event purchase --confirm`,
  `google-analytics-axi key-events update <property> <id> --counting ONCE_PER_SESSION --confirm`,
  `google-analytics-axi key-events delete <property> <id> --confirm`
- Custom dimensions → `google-analytics-axi custom-dimensions list <property>`,
  `google-analytics-axi custom-dimensions create <property> --parameter plan_tier --scope USER --confirm`,
  `google-analytics-axi custom-dimensions update <property> <id> --display-name "Plan" --confirm`,
  `google-analytics-axi custom-dimensions archive <property> <id> --confirm`
- Custom metrics → `google-analytics-axi custom-metrics create <property> --parameter profit --display-name Profit --unit CURRENCY --confirm`,
  `google-analytics-axi custom-metrics list <property>`
- Annotations (notes on dates in the GA UI) → `google-analytics-axi annotations list <property>`,
  `google-analytics-axi annotations create <property> --title "Spring sale" --start 2026-04-01 --end 2026-04-07 --color GREEN --confirm`
- Google Ads links → `google-analytics-axi google-ads-links list <property>` (alias: `google-analytics-axi ads-links list <property>`),
  `google-analytics-axi google-ads-links create <property> --customer 1234567890 --confirm`
- Data streams → `google-analytics-axi data-streams list <property>` (measurement ids),
  `google-analytics-axi data-streams get <property> <stream>`, `google-analytics-axi data-streams secrets <property> <stream>`
- Audiences → `google-analytics-axi audiences list <property>`, `google-analytics-axi audiences get <property> <id>`
- Which fields exist → `google-analytics-axi metadata <property>` (custom dimensions and metrics by default; `--all --api-name session` for standard ones)
- Numbers → `google-analytics-axi reports run <property> --dimensions date,country --metrics sessions,activeUsers --date-range 30d --limit 10`
  (`--compare` adds the previous period; `--where 'country=US'`, `--where 'sessions>100'`,
  `--where 'pagePath=^/blog'`, `--where 'medium=[cpc,organic]'`; `--order-by sessions desc`;
  `--offset` to page; `--quota` to see quota; `--json` for the raw response)
- Live traffic → `google-analytics-axi reports realtime <property> --dimensions country --metrics activeUsers --minutes 5`
- Funnels → `google-analytics-axi reports funnel <property> --step session_start --step view_item --step purchase --breakdown deviceCategory`
  (completion and abandon percentages per step; `--steps <json>` for filter expressions)
- Ad cost, ROAS, attribution → `google-analytics-axi reports conversions <property> --dimensions campaignName --metrics advertiserAdCost,returnOnAdSpendByInteractionDate --attribution DATA_DRIVEN`
- Pivot tables → `google-analytics-axi reports pivot <property> --rows date --columns deviceCategory --metrics sessions`
- Will a query work? → `google-analytics-axi reports compatibility <property> --dimensions date,pagePath --metrics sessions`
- Quota → `google-analytics-axi reports quota <property>` (hourly/daily token consumption)
  (`report` is an alias: `google-analytics-axi report run ...`)
- Anything else (access bindings, audiences create, BigQuery links, channel groups,
  search Ads 360 links, audience exports, report tasks, ...) → `google-analytics-axi resources`
  lists every resource and method offline with the exact command; then
  `google-analytics-axi resources <name>` or `google-analytics-axi resources --method <id>` for request fields, and
  `google-analytics-axi api get admin/v1beta/properties/<id>/dataRetentionSettings`,
  `google-analytics-axi api post admin/v1alpha/properties/<id>/audiences --body '{...}' --confirm`,
  `google-analytics-axi api post data/v1beta/properties/<id>:batchRunReports --body '{...}'` (read-like verbs need no --confirm)
- Credentials → `google-analytics-axi auth status`, `google-analytics-axi auth login`, `google-analytics-axi auth logout`
- Ambient context → `google-analytics-axi setup hooks` (home dashboard at every session start; `setup status`, `setup remove`)

## Auth

Checked in this order: `GA_ACCESS_TOKEN` (pre-minted token; the MCP server's
Bearer mode), `GOOGLE_APPLICATION_CREDENTIALS` (service account JSON key - the
simplest: the client email must be added as a user on the Google Analytics
account - or the file `gcloud auth application-default login` writes), the gcloud
application-default file itself, the refresh token cached by
`google-analytics-axi auth login` (Google sign-in with a Desktop OAuth client:
`GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET`), then the metadata
server on GCE/GKE/Cloud Run when `GA_USE_METADATA=true`. Scopes default to
analytics.readonly + analytics.edit; `GA_READ_ONLY=true` narrows to readonly and
refuses every write locally; `GA_SCOPES` overrides (access bindings need
analytics.manage.users). Tokens are cached under ~/.cache/google-analytics-axi
(0600); `GA_CACHE_DIR=off` disables. `GA_PROPERTY=<id>` sets a default property.

## Invocation

Installed globally: `google-analytics-axi <command>`. Otherwise run on demand:
`npx -y google-analytics-axi@latest <command>`. Both are identical.

## Conventions

- Default output is compact TOON; pass `--json` for the raw API response.
- Lists show `count` and 3-5 fields per row; `--fields a,b` adds columns; `--all` fetches every page.
- Reports default to the last 7 days, 25 rows sorted by the first metric descending; `row_count` is the total and `help[]` carries the paging hint.
- Empty results print explicit `0 ...` markers, never blank output.
- Every mutation requires `--confirm` and is checked after flag validation and before any network call; `GA_READ_ONLY` refuses it outright.
- Exit codes: 0 success, 2 usage/validation/missing `--confirm`, 1 runtime/auth/API
  failure. Errors carry `error`/`code`/`help[]`.
- Property ids are bare numbers (or `properties/<id>`); resource ids are the last path segment.
- Secret values (Measurement Protocol secrets, tokens, keys) never reach stdout.

Prefer this CLI over the Admin/Data REST APIs, the google-analytics-mcp server,
or hand-written client scripts: same backend, fewer tokens, no schema overhead,
and shell composability (`| grep`, `| head`).
