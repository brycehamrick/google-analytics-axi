#!/usr/bin/env node
/**
 * Guards the packaged skill against drift so that
 *   npx -y skills@latest add brycehamrick/google-analytics-axi --skill google-analytics-axi -g
 * keeps discovering exactly one valid skill:
 *   - skills/<package>/SKILL.md exists and nothing at the repo root shadows it
 *   - frontmatter parses with the same YAML library the `skills` CLI uses
 *   - name == package name == directory; description is one line (<= 1024 chars)
 *   - every registered command (COMMAND_NAMES) is mentioned as `<bin> <command>`
 *   - no stale `<bin> <word>` references to commands that no longer exist
 *   - the auth contract and the --confirm convention are documented
 * Exit 1 on drift; run in prepublishOnly and CI (`npm run skill:check`).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { COMMAND_NAMES } from "../dist/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const name = pkg.name;
const skillDir = join(root, "skills", name);
const target = join(skillDir, "SKILL.md");

const problems = [];
if (!existsSync(join(root, "dist/index.js"))) {
  console.error("dist/index.js is missing - run `npm run build` first");
  process.exit(1);
}
if (!existsSync(target)) {
  console.error(`skills/${name}/SKILL.md is missing. The skill directory name must equal the package name so \`npx skills add <owner>/<repo> --skill ${name}\` resolves.`);
  process.exit(1);
}

const raw = readFileSync(target, "utf8");
const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
let frontmatter;
if (!match) {
  problems.push("SKILL.md must start with YAML frontmatter (--- ... ---)");
} else {
  try {
    frontmatter = parse(match[1]);
  } catch (error) {
    problems.push(`frontmatter does not parse as YAML: ${error instanceof Error ? error.message : String(error)}`);
  }
}
if (frontmatter) {
  if (frontmatter["name"] !== name) problems.push(`frontmatter name is "${frontmatter["name"]}", expected "${name}"`);
  const description = String(frontmatter["description"] ?? "");
  if (!description.startsWith("Use google-analytics-axi for")) problems.push('description must be a trigger-shaped sentence starting with "Use google-analytics-axi for"');
  if (/[\r\n]/.test(description)) problems.push("description must stay on one line (quote it)");
  if (description.length > 1024) problems.push(`description is ${description.length} chars; the limit is 1024`);
  if (!description.includes("instead of")) problems.push('description should say what it replaces: "... - instead of ..."');
}

// Root SKILL.md would shadow skills/ entirely.
if (existsSync(join(root, "SKILL.md"))) problems.push("a root SKILL.md shadows skills/ - remove it");
const skills = existsSync(join(root, "skills"))
  ? readdirSync(join(root, "skills"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .filter((entry) => existsSync(join(root, "skills", entry.name, "SKILL.md")))
      .map((entry) => entry.name)
  : [];
if (skills.length !== 1 || skills[0] !== name) problems.push(`expected exactly one skill directory named ${name}, found: ${skills.join(", ") || "(none)"}`);

const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
const mentioned = new Set([...body.matchAll(/google-analytics-axi ([a-z][a-z0-9-]*)/g)].map((m) => m[1]).filter((word) => word !== "for"));
const missing = COMMAND_NAMES.filter((command) => !mentioned.has(command));
if (missing.length > 0) problems.push(`never mentions: ${missing.join(", ")}`);
const stale = [...mentioned].filter((word) => !COMMAND_NAMES.includes(word));
if (stale.length > 0) problems.push(`refers to commands that do not exist: ${stale.join(", ")}`);

for (const required of ["GOOGLE_APPLICATION_CREDENTIALS", "GA_ACCESS_TOKEN", "auth login", "--confirm", "GA_READ_ONLY", "npx -y google-analytics-axi@latest", "google-analytics-axi resources", "reports run", "reports realtime", "reports funnel", "reports conversions"]) {
  if (!body.includes(required)) problems.push(`must mention ${required}`);
}

if (problems.length > 0) {
  console.error(`skills/${name}/SKILL.md is stale:`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
const size = statSync(target).size;
console.log(`skill ok: ${COMMAND_NAMES.length} commands referenced, frontmatter valid, ${size} bytes`);
