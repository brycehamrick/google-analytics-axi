import { createHash, createSign, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AxiError } from "axi-sdk-js";
import { redact } from "../lib/env.js";
import { VERSION } from "../version.js";
const EXPIRY_BUFFER_MS = 120_000;
const TOKEN_TIMEOUT_MS = 15_000;
export const USER_AGENT = `google-analytics-axi/${VERSION} (+https://github.com/brycehamrick/google-analytics-axi)`;
function base64url(input) {
    return Buffer.from(input).toString("base64url");
}
function sha256(input) {
    return createHash("sha256").update(input).digest("hex");
}
export function formBody(params) {
    return new URLSearchParams(params).toString();
}
function readCache(path) {
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        if (parsed &&
            typeof parsed === "object" &&
            typeof parsed.key === "string" &&
            typeof parsed.accessToken === "string" &&
            typeof parsed.expiresAt === "number") {
            return parsed;
        }
    }
    catch {
        // Missing or corrupt cache: fall through to a fresh token.
    }
    return undefined;
}
function writeCache(path, token) {
    try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        const tmp = `${path}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(token), { mode: 0o600 });
        renameSync(tmp, path);
    }
    catch {
        // A read-only home or a full disk must not fail the command.
    }
}
/** Sign a service-account JWT (RS256) with the PKCS#8 PEM from the key file. */
export function signServiceAccountJwt(input) {
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const iat = Math.floor(input.now / 1000);
    const claims = base64url(JSON.stringify({ iss: input.clientEmail, scope: input.scopes.join(" "), aud: input.tokenUrl, iat, exp: iat + 3600 }));
    const signingInput = `${header}.${claims}`;
    const pem = input.privateKey.replace(/\\n/g, "\n").trim();
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput);
    signer.end();
    let signature;
    try {
        signature = signer.sign(pem);
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new AxiError("service account private_key could not be parsed for signing", "VALIDATION_ERROR", [
            `Re-download the JSON key from the Google Cloud console (${redact(message)})`,
        ]);
    }
    return `${signingInput}.${base64url(signature)}`;
}
export function createTokenProvider(config, deps = {}) {
    const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
    const now = deps.now ?? (() => Date.now());
    const redactor = (text) => redact(text, config.secrets);
    const keyMaterial = (() => {
        switch (config.authMethod) {
            case "service-account": {
                const creds = config.credentials;
                if (creds?.type !== "service-account")
                    throw new Error("internal: credential type mismatch");
                return `service-account|${creds.clientEmail}|${sha256(creds.privateKey)}`;
            }
            case "authorized-user":
            case "oauth-login": {
                const creds = config.credentials;
                if (creds?.type !== "authorized-user")
                    throw new Error("internal: credential type mismatch");
                return `${creds.type}|${creds.clientId}|${sha256(creds.refreshToken)}`;
            }
            case "metadata":
                return `metadata|${config.metadataHost}`;
            default:
                return undefined;
        }
    })();
    const cacheKey = keyMaterial ? sha256(`${keyMaterial}|${config.scopes.join(" ")}|${config.tokenUrl}`).slice(0, 16) : undefined;
    const cachePath = config.cacheDir && cacheKey ? join(config.cacheDir, "tokens", `${cacheKey}.json`) : undefined;
    let memory;
    function parseTokenResponse(body, endpoint) {
        const accessToken = typeof body["access_token"] === "string" ? body["access_token"] : undefined;
        const expiresInRaw = body["expires_in"];
        const expiresIn = typeof expiresInRaw === "number" && expiresInRaw > 0 ? expiresInRaw : Number(expiresInRaw) > 0 ? Number(expiresInRaw) : 3600;
        if (!accessToken) {
            throw new AxiError(`token endpoint returned no access_token (${endpoint})`, "AUTH_REQUIRED", [
                "If this persists, re-create the credential",
            ]);
        }
        return { key: cacheKey ?? "static", accessToken, expiresAt: now() + Math.max(expiresIn * 1000 - EXPIRY_BUFFER_MS, 60_000) };
    }
    async function postToken(params) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), TOKEN_TIMEOUT_MS);
        let response;
        try {
            response = await fetchImpl(config.tokenUrl, {
                method: "POST",
                headers: {
                    "content-type": "application/x-www-form-urlencoded",
                    accept: "application/json",
                    "user-agent": USER_AGENT,
                },
                body: formBody(params),
                signal: controller.signal,
            });
        }
        catch (error) {
            clearTimeout(timer);
            const message = error instanceof Error ? error.message : String(error);
            if (error instanceof Error && error.name === "AbortError") {
                throw new AxiError(`token request timed out after ${TOKEN_TIMEOUT_MS}ms (${config.tokenUrl})`, "TIMEOUT", [
                    "Retry; check your network or GA_OAUTH_TOKEN_URL",
                ]);
            }
            throw new AxiError(`network error reaching the token endpoint ${config.tokenUrl}: ${redactor(message)}`, "NETWORK_ERROR", ["Check your connection and GA_OAUTH_TOKEN_URL"]);
        }
        clearTimeout(timer);
        const bodyText = await response.text().catch(() => "");
        let body = {};
        try {
            const parsed = JSON.parse(bodyText);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
                body = parsed;
        }
        catch {
            // Non-JSON error body; handled below via status.
        }
        if (!response.ok) {
            throw tokenEndpointError(response.status, body, bodyText, response.headers.get("retry-after"), config, redactor);
        }
        return parseTokenResponse(body, config.tokenUrl);
    }
    async function fetchMetadata() {
        const host = config.metadataHost ?? "metadata.google.internal";
        const url = `http://${host}/computeMetadata/v1/instance/service-accounts/default/token?scopes=${encodeURIComponent(config.scopes.join(" "))}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3_000);
        let response;
        try {
            response = await fetchImpl(url, {
                method: "GET",
                headers: { "metadata-flavor": "Google", accept: "application/json", "user-agent": USER_AGENT },
                signal: controller.signal,
            });
        }
        catch (error) {
            clearTimeout(timer);
            const message = error instanceof Error ? error.message : String(error);
            throw new AxiError(`metadata server unreachable at ${host}: ${redactor(message)}`, "AUTH_REQUIRED", [
                "GA_USE_METADATA / GCE_METADATA_HOST is for GCE, GKE and Cloud Run only",
                "Elsewhere use GOOGLE_APPLICATION_CREDENTIALS or GA_ACCESS_TOKEN",
            ]);
        }
        clearTimeout(timer);
        const bodyText = await response.text().catch(() => "");
        let body = {};
        try {
            const parsed = JSON.parse(bodyText);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
                body = parsed;
        }
        catch {
            // fallthrough
        }
        if (!response.ok) {
            throw new AxiError(`metadata server returned HTTP ${response.status} for the default service account token`, "AUTH_REQUIRED", [
                "Check that the attached service account has the Google Analytics scopes granted at deploy time",
            ]);
        }
        return parseTokenResponse(body, `metadata://${host}`);
    }
    async function mint() {
        switch (config.authMethod) {
            case "access-token":
                return { key: "static", accessToken: config.accessToken, expiresAt: Number.MAX_SAFE_INTEGER };
            case "service-account": {
                const creds = config.credentials;
                if (creds?.type !== "service-account")
                    throw new Error("internal: credential type mismatch");
                const assertion = signServiceAccountJwt({
                    clientEmail: creds.clientEmail,
                    privateKey: creds.privateKey,
                    scopes: config.scopes,
                    tokenUrl: config.tokenUrl,
                    now: now(),
                });
                return postToken({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion });
            }
            case "authorized-user":
            case "oauth-login": {
                const creds = config.credentials;
                if (creds.type !== "authorized-user")
                    throw new Error("internal: credential type mismatch");
                return postToken({
                    grant_type: "refresh_token",
                    refresh_token: creds.refreshToken,
                    client_id: creds.clientId,
                    client_secret: creds.clientSecret,
                });
            }
            case "metadata":
                return fetchMetadata();
            case "none":
            default:
                throw new AxiError("no Google credentials configured", "AUTH_REQUIRED", [
                    `Easiest: export GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json`,
                    `Or a pre-minted token: export ${"GA_ACCESS_TOKEN"}=$(gcloud auth print-access-token --scopes=https://www.googleapis.com/auth/analytics.readonly)`,
                    "Or `google-analytics-axi auth login` with a Desktop OAuth client",
                ]);
        }
    }
    return {
        refreshable: config.authMethod !== "access-token" && config.authMethod !== "none",
        async getToken() {
            if (memory && memory.expiresAt > now())
                return memory.accessToken;
            if (cachePath) {
                const disk = readCache(cachePath);
                if (disk && disk.key === cacheKey && disk.expiresAt > now()) {
                    memory = disk;
                    return disk.accessToken;
                }
            }
            const fresh = await mint();
            memory = fresh;
            if (cachePath)
                writeCache(cachePath, fresh);
            return fresh.accessToken;
        },
        async invalidate() {
            memory = undefined;
            if (cachePath) {
                try {
                    rmSync(cachePath, { force: true });
                }
                catch {
                    // Ignore.
                }
            }
        },
        cacheStatus() {
            if (!cachePath)
                return undefined;
            const disk = readCache(cachePath);
            if (!disk || disk.key !== cacheKey)
                return { cached: false };
            if (disk.expiresAt <= now())
                return { cached: false };
            return { cached: true, expiresAt: new Date(disk.expiresAt + EXPIRY_BUFFER_MS).toISOString() };
        },
    };
}
function tokenEndpointError(status, body, bodyText, retryAfter, config, redactor) {
    const error = typeof body["error"] === "string" ? body["error"] : "";
    const description = typeof body["error_description"] === "string" ? body["error_description"] : "";
    const detail = redactor([error, description].filter(Boolean).join(": ") || bodyText.slice(0, 200));
    const hints = (() => {
        switch (config.authMethod) {
            case "service-account":
                return [
                    "Check that GOOGLE_APPLICATION_CREDENTIALS points to a current service account key (IAM & Admin > Service Accounts > Keys)",
                    "The key may have been revoked or deleted; create a new JSON key if so",
                ];
            case "oauth-login":
                return ["The refresh token expired or was revoked: run `google-analytics-axi auth logout` then `auth login` again"];
            case "authorized-user":
                return [
                    "The refresh token expired or was revoked: re-run `gcloud auth application-default login --scopes=https://www.googleapis.com/auth/analytics.readonly,https://www.googleapis.com/auth/analytics.edit`",
                    "Or run `google-analytics-axi auth login`",
                ];
            default:
                return ["Check the credential and try again"];
        }
    })();
    if (status === 429) {
        return new AxiError(`token endpoint rate limit hit (HTTP 429${retryAfter ? `, Retry-After ${retryAfter}s` : ""})`, "RATE_LIMITED", ["Tokens are cached under GA_CACHE_DIR; wait for the retry window before retrying"]);
    }
    if (status === 400 && error === "invalid_scope") {
        return new AxiError(`token endpoint rejected the requested scopes: ${detail}`, "VALIDATION_ERROR", [
            `Check GA_SCOPES (currently ${config.scopes.join(" ")})`,
        ]);
    }
    if (status === 400 || status === 401 || status === 403) {
        return new AxiError(`Google rejected the credential (HTTP ${status} at the token endpoint): ${detail}`, "AUTH_REQUIRED", hints);
    }
    return new AxiError(`token endpoint HTTP ${status}: ${detail}`, "API_ERROR");
}
/** Random state/verifier helpers shared with the OAuth login flow. */
export function randomToken(bytes = 32) {
    return base64url(randomBytes(bytes));
}
