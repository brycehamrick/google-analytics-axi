# Authentication

`google-analytics-axi` speaks to two Google APIs - the **Admin API**
(`analyticsadmin.googleapis.com`) and the **Data API** (`analyticsdata.googleapis.com`)
- with a standard Google OAuth 2.0 access token. This document describes how
that token is obtained, how each method maps to the authentication surfaces of
[google-analytics-mcp](https://github.com/googleanalytics/google-analytics-mcp),
and the rules that keep credentials out of output.

No dependency on `google-auth-library` is used: the token provider in
`src/api/google-auth.ts` is ~250 lines on top of `fetch` and `node:crypto`.

## Credential precedence

`resolveConfig` picks the first source that is configured. Exactly one is
active per invocation; it is shown by `google-analytics-axi auth status`.

| # | Source | `auth status` method | MCP equivalent |
| --- | --- | --- | --- |
| 1 | `GA_ACCESS_TOKEN` | `access-token` | The server's per-request `Authorization: Bearer` pass-through (`--transport http` without `--oauth`) |
| 2 | `GOOGLE_APPLICATION_CREDENTIALS` pointing at a `service_account` JSON key | `service-account` | ADC in stdio mode (`google.auth.default`) with a service-account key |
| 3 | `GOOGLE_APPLICATION_CREDENTIALS` pointing at an `authorized_user` file (what `gcloud auth application-default login` writes) | `authorized-user` | ADC with user credentials |
| 4 | The gcloud well-known ADC file (`$CLOUDSDK_CONFIG/application_default_credentials.json`, then the platform default) | `authorized-user` | ADC's well-known file lookup |
| 5 | The refresh token stored by `auth login` | `oauth-login` | The server's built-in Google OAuth consent flow (`--oauth`) |
| 6 | The metadata server (`GA_USE_METADATA=true` or `GCE_METADATA_HOST`) | `metadata` | ADC on GCE / GKE / Cloud Run |

Setting `GA_ACCESS_TOKEN` **and** `GOOGLE_APPLICATION_CREDENTIALS` is a usage
error (exit 2) rather than a silent precedence win, so an agent notices the
stale variable.

## Service account key (recommended starting point)

```sh
export GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json
```

The key file is read eagerly so a missing, relative or malformed file fails
before any network call. The token is minted by signing a JWT with the key
(RS256, `node:crypto`) and exchanging it at `https://oauth2.googleapis.com/token`:

```
grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=<jwt>
```

JWT claims: `iss` = `client_email`, `scope` = the requested scopes, `aud` =
the token endpoint, `exp` = one hour. The service account's email must be added
as a user on the Google Analytics account (Admin > Account users); role
Viewer/Analyst for reads, Marketer/Editor for writes.

## Your Google account

Either let gcloud write ADC credentials:

```sh
gcloud auth application-default login \
  --scopes=https://www.googleapis.com/auth/analytics.readonly,https://www.googleapis.com/auth/analytics.edit
```

or sign in through the CLI with a Desktop OAuth client:

```sh
export GOOGLE_OAUTH_CLIENT_ID=... GOOGLE_OAUTH_CLIENT_SECRET=...
google-analytics-axi auth login            # opens a browser
google-analytics-axi auth login --no-browser --port 8080
```

`auth login` runs the RFC 8252 installed-app flow: PKCE (S256), a random
`state`, a loopback redirect on `http://127.0.0.1:<free port>`,
`access_type=offline&prompt=consent` so Google returns a refresh token. The
token is written to `$GA_CONFIG_DIR/credentials.json` (default
`~/.config/google-analytics-axi/credentials.json`, mode 0600) **in gcloud's
own `authorized_user` format**, so the same file also works as
`GOOGLE_APPLICATION_CREDENTIALS`. `auth logout` revokes it at Google and
deletes the file.

Both `authorized_user` paths refresh with the standard grant (`grant_type=
refresh_token`, no scope parameter) and map `invalid_grant` to `AUTH_REQUIRED`
with the matching re-login hint.

## Pre-minted token

```sh
export GA_ACCESS_TOKEN="$(gcloud auth print-access-token --scopes=https://www.googleapis.com/auth/analytics.readonly)"
```

Used verbatim; a 401 cannot be recovered locally, so the error says so. This is
the right tool for workload identity federation environments (where
`type: external_account` files are the norm and are intentionally unsupported
here) and for CI.

## Metadata server

Opt in with `GA_USE_METADATA=true` (or by setting `GCE_METADATA_HOST`). The
provider calls `http://<host>/computeMetadata/v1/instance/service-accounts/
default/token?scopes=...` with `Metadata-Flavor: Google`. It is opt-in so a
laptop without credentials fails instantly instead of waiting on a DNS lookup;
`auth status` shows `metadata` when active.

## Scopes

Default: `analytics.readonly` + `analytics.edit`. GA_SCOPES overrides
(space or comma separated, must be `https://www.googleapis.com/auth/...` URLs).
`GA_READ_ONLY=true` requests only `analytics.readonly` and refuses every write
before any network call - the inverse of the MCP server's `--allow-write`
flag: writes exist and are `--confirm`-gated, but can be switched off
entirely. A hand-narrowed `GA_SCOPES` without `analytics.edit` also refuses
writes locally.

Endpoints that need other scopes (`accessBindings` -> `analytics.manage.users`,
`properties.chat` -> `analytics.chatbot.read`) are reachable through `api`;
the 403 mapper recognises `ACCESS_TOKEN_SCOPE_INSUFFICIENT` and names the
scope to add. The `resources` command lists each method's accepted scopes.

## Token cache

Every CLI invocation is a new process, so access tokens are cached at
`$GA_CACHE_DIR/tokens/<key>.json` (default `~/.cache/google-analytics-axi`),
mode 0600, with a two-minute expiry buffer. `<key>` is a hash of the
credential identity, the scopes and the token endpoint, so switching scopes
or credentials never reuses a stale token. `GA_CACHE_DIR=off` disables it. A
401 from an API invalidates the cached token and replays the request once
when the credential can be re-minted.

## What never leaves the machine

- `auth status` prints the method, the credential *source* (env var name or
  `~/`-collapsed path), scopes and cache state - never the token, key or
  refresh token. The service account email is shown because it is how you
  verify which identity is in use (as `gcloud auth list` does).
- Every error message passes through `redact()`, which strips `ya29.` tokens,
  JWTs, `AIza` API keys, OAuth authorization codes, PEM blocks and the loaded
  credential's own fields.
- Measurement Protocol secret values are redacted in `data-streams secrets`
  (also under `--json`); create a new secret via `api post` and read the value
  from that single response.
- Tests run with no credentials and a fake `fetch`; the OAuth login test uses a
  key generated for the run and a loopback server.
