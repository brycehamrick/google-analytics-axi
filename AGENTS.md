# AGENTS.md

Guidance for AI agents working in this repository.

## What this is

`google-analytics-axi` is an AXI-compliant CLI over the Google Analytics
**Admin API** (`analyticsadmin.googleapis.com`, v1beta + v1alpha) and **Data
API** (`analyticsdata.googleapis.com`, v1beta + v1alpha), and a complete port
of google-analytics-mcp. It is intended for the [AXI catalog](https://axi.md/).
Keep the AXI principles in mind for every change:

1. TOON output by default, `--json` opt-in (raw API response)
2. 3-5 field list schemas by default (`stableRows` keeps the tabular form;
   `--fields` adds columns)
3. Truncate with size hints, `--full` escape hatch
4. Pre-computed aggregates (`row_count`, totals, sampled percent, funnel
   completion/abandon rates, stream and key event counts on `properties get`)
5. Definitive empty states ("0 rows matched")
6. Structured errors on stdout; exit 2 usage / 1 runtime; unknown flags fail
   loud; never prompt
7. Ambient context via `setup hooks`, opt-in only; packaged skill in
   `skills/google-analytics-axi/SKILL.md`
8. No-args home view is live content, not help (zero network calls when
   unauthenticated)
9. `help[]` next steps after output
10. Every command has a concise `--help`

## Hard rules

- **Never commit secrets or account data.** `GOOGLE_APPLICATION_CREDENTIALS`
  stays in the environment. Tests must pass with no credentials set and the CLI
  smoke test strips every `GA_*` / `GOOGLE_*` variable plus the gcloud config.
  Never echo a key, token, refresh token, service account email at a real
  project, property id, or account id into files, tests, docs, examples, or
  memory notes - use `sa@example.invalid`, `123456789`, `a@b.com`-style
  placeholders. `.gitleaks.toml` allowlists the fake fixtures in `test/`.
- **No real account data in tests or fixtures.** Sample payloads in
  `test/helpers.ts` are synthetic.
- **Validate before you spend quota.** Order is: flags -> `requireAuth` ->
  `requireWrite` -> `--confirm` -> network. A bad date range, `--where`
  field, name or limit must fail locally with exit 2 and zero network calls.
  `propertyArg` resolves the property only; every command calls `requireAuth`
  after its own validation. Every new flag needs a local check when Google
  documents its domain.
- **Mutations require `--confirm`, verified before any network call**, and are
  refused under `GA_READ_ONLY`. A test must exist for each gate proving no
  client call happens without it. Read-like POSTs through `api`
  (`:runReport`, `:checkCompatibility`, `:query`, ...) are the exception; the
  set lives in `src/commands/api.ts` (`READ_LIKE_VERBS`).
- **Exit codes:** `VALIDATION_ERROR` (and only it) maps to exit 2; everything
  else is 1. The SDK's `exitCodeForError` owns this - do not hand-roll it.
- **Token scrubbing:** every error path goes through `redact()` with the
  loaded credential's fields as secrets. Measurement Protocol secret values are
  redacted even under `--json`.
- **The catalog is generated.** `src/api/catalog.ts` and
  `docs/API-COVERAGE.md` come from `scripts/generate-catalog.mjs` reading
  Google's discovery documents. Never hand-edit them; run
  `npm run catalog:generate` (add `--from-dir <dir>` to read downloaded
  copies). `npm run catalog:check` is offline and fails on drift between the
  catalog and the coverage doc. `CURATED` keys are version-aware: a bare id
  applies to v1beta, `@v1alpha` for v1alpha-only methods.
- **Network access lives in `src/api/` only** (`client.ts`, `google-auth.ts`,
  `oauth-login.ts`). Commands receive a `GaClient`; tests pass the fake in
  `test/helpers.ts`. Do not call `fetch` from command code.
- **Commit `dist/` with every source change** (`npm run build`). The build
  output ships in the repo so clone-and-run and git installs need no build step.
- **Keep `skills/google-analytics-axi/SKILL.md` in sync.** `npm run
  skill:check` fails on a missing/unparseable frontmatter, a stale command
  reference, or an unmentioned command; `prepublishOnly` runs it. The
  frontmatter `description` must be quoted, on one line, <= 1024 chars.

## Layout

```
bin/google-analytics-axi.js  entrypoint; fast-path version probe, then dist/
src/version.ts               leaf module (node builtins only) for the fast path
src/index.ts                 runAxiCli registration (COMMAND_NAMES + help map)
src/context.ts               config + lazy client
src/lib/                     args (strict parseArgs, repeated flags), env (config,
                             ADC discovery, redaction), auth (guards), property
                             (resource names), dates, where (filter grammar),
                             report (request building + shaping), validate
                             (Admin API naming rules), output, truncate, coerce
src/api/google-auth.ts       token provider: SA JWT, refresh, static, metadata; disk cache
src/api/oauth-login.ts       RFC 8252 loopback login + 0600 credential store
src/api/client.ts            REST client: bearer auth, bounded retries, Google error mapping
src/api/catalog.ts           GENERATED: every Admin/Data API method (248)
src/commands/                one file per family + shared.ts helpers
skills/google-analytics-axi/ installable agent skill (checked by scripts/check-skill.mjs)
docs/API-COVERAGE.md         GENERATED: every method -> command
docs/authentication.md       credential precedence, scopes, caching, MCP mapping
catalog-contribution/        catalog entry + runbook (submit only when asked)
test/                        vitest; helpers.ts fake client; cli.test.ts runs the binary
scripts/                     generate-catalog, check-skill, scan-secrets
```

## Commands

```
npm run build       # tsc -> dist/ (committed; rebuild on change)
npm test            # builds, then vitest run (no credentials needed)
npm run typecheck
npm run catalog:generate   # after Google's discovery docs change
npm run catalog:check      # offline CI gate
npm run skill:check        # CI gate for the packaged skill
npm run secrets:scan       # gitleaks-complementary scan
```

Run the CLI locally with `node bin/google-analytics-axi.js` (after
`npm run build`). For isolated runs set `CLOUDSDK_CONFIG`, `GA_CONFIG_DIR` and
`GA_CACHE_DIR` to scratch paths so the real gcloud ADC file is never picked up.
Live smoke testing uses read-only commands against a test property; never run
mutation commands against a real account in CI or agent sessions.

## Conventions

- REST bodies are camelCase (`dateRanges`, `dimensionFilter`); Admin PATCH
  `updateMask` uses snake_case field names (`display_name`). Property ids are
  strings; `properties/<id>` and bare ids are both accepted.
- Google reports numbers as strings; `numericOrString` turns them into
  numbers for TOON. Rows are keyed from `dimensionHeaders`/`metricHeaders`;
  use `stableRows` so mixed rows stay tabular.
- `--date-range` grammar and `--where` grammar live in `src/lib/dates.ts` and
  `src/lib/where.ts`; keep `reports --help` and the skill in step with them.
- Node's `parseArgs` rejects `--flag -value` as ambiguous; the `-<field>`
  descending order-by form is documented as `--order-by=-<field>`.
- The Admin v1beta `properties.list` marks `filter` as **required**, so
  `properties list` needs `--account`; `accounts` is the all-accounts overview.
- `createReportingDataAnnotation` posts the annotation itself (no wrapper
  request); `parent` is the path template's `{propertiesId}`.
- The login file is written in gcloud's `authorized_user` snake_case format so
  it doubles as an ADC file; the in-memory type uses `authorized-user`.
- New commands: add the module under `src/commands/`, register it in
  `src/index.ts` (commands + COMMAND_HELP + COMMAND_NAMES), map its methods in
  `scripts/generate-catalog.mjs` (`CURATED`), regenerate the catalog, and
  extend the skill + README. New test for every gate and every new flag.
- Do not silence TS6133 with re-exports; remove the unused import.
