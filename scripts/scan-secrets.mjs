#!/usr/bin/env node
/**
 * Pre-commit secret scan (complements gitleaks in CI). Prints file names only,
 * never values. Fails when credential-looking content appears anywhere in the
 * tree except node_modules/.git/dist/.github, the lockfile, and test/ (whose
 * redaction tests need realistic-looking fake tokens; .gitleaks.toml carries the
 * matching allowlist for CI).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".github", "test"]);
const SKIP_FILES = new Set(["package-lock.json", "scan-secrets.mjs", ".env", ".env.example"]);
const TEXT_EXT = /\.(ts|js|mjs|json|md|yml|yaml|txt|example)$/i;

const patterns = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/, "a PEM private key block"],
  [/\bya29\.[A-Za-z0-9._-]{20,}/, "a Google access token (ya29.)"],
  [/\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/, "a JWT"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "a Google API key (AIza...)"],
  [/\b4\/0[A-Za-z0-9_-]{30,}/, "an OAuth authorization code"],
  [/"private_key"\s*:\s*"-----BEGIN/, "an inline service account private_key"],
  [/"(client_secret|refresh_token)"\s*:\s*"[A-Za-z0-9/_-]{24,}"/, "an OAuth client secret or refresh token value"],
  [/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*"?(client_email|project_id)/, "account metadata"],
  [/\bGA_ACCESS_TOKEN\s*=\s*["']?[A-Za-z0-9._~+/=-]{24,}/, "GA_ACCESS_TOKEN assigned a real-looking token"],
  [/\bGOOGLE_OAUTH_CLIENT_SECRET\s*=\s*["']?(?!your|example|<)[^\s"']{24,}/, "GOOGLE_OAUTH_CLIENT_SECRET assigned a real-looking value"],
];

const hits = new Map();
function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full);
      continue;
    }
    if (SKIP_FILES.has(entry) || !TEXT_EXT.test(entry)) continue;
    const text = readFileSync(full, "utf8");
    for (const [re, label] of patterns) {
      if (re.test(text)) hits.set(full, [...(hits.get(full) ?? []), label]);
    }
    // Google key files are JSON with a client_email at a real project domain.
    if (/@[a-z0-9-]+\.iam\.gserviceaccount\.com/.test(text) && entry !== ".env.example") {
      hits.set(full, [...(hits.get(full) ?? []), "a service account email"]);
    }
  }
}
walk(root);

if (hits.size > 0) {
  console.error("secret scan failed - credential-looking content in:");
  for (const [file, labels] of hits) console.error(`  - ${file.replace(`${root}/`, "")}: ${labels.join("; ")}`);
  process.exit(1);
}
console.log("secret scan ok: no credential-looking literals in the tree");
