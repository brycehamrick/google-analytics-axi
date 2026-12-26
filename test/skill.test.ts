import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { COMMAND_NAMES } from "../src/index.js";

/**
 * Skill drift guard (also run as `npm run skill:check`). `npx -y skills@latest add
 * brycehamrick/google-analytics-axi --skill google-analytics-axi -g` must
 * discover and install the skill, so these checks mirror what that CLI and
 * the agents it installs into require. A broken frontmatter is not an error
 * there - the skill is skipped and the command reports "No valid skills found".
 */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { name: string; files?: string[] };
const skillDir = join(repoRoot, "skills", pkg.name);
const skillPath = join(skillDir, "SKILL.md");
const raw = readFileSync(skillPath, "utf8");

function frontmatter(): Record<string, unknown> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!match) throw new Error("SKILL.md has no YAML frontmatter");
  return parse(match[1]!) as Record<string, unknown>;
}

const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
const commandsMentioned = () => [...body.matchAll(/google-analytics-axi ([a-z][a-z0-9-]*)/g)].map((match) => match[1]!).filter((word) => word !== "for");

describe(`skills/${pkg.name}/SKILL.md`, () => {
  it("has frontmatter that parses, with a name and description", () => {
    let data: Record<string, unknown> | undefined;
    expect(() => {
      data = frontmatter();
    }).not.toThrow();
    expect(data!["name"]).toBe(pkg.name);
    expect(typeof data!["description"]).toBe("string");
  });

  it("is named after the package and its directory, as a valid skill slug", () => {
    const name = frontmatter()["name"];
    expect(name).toBe(pkg.name);
    expect(name).toBe(basename(skillDir));
    expect(String(name)).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(String(name).length).toBeLessThanOrEqual(64);
  });

  it("keeps the description on one line within the 1024-character limit, shaped as a trigger", () => {
    const description = String(frontmatter()["description"]);
    expect(description).not.toMatch(/[\r\n]/);
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(description.startsWith("Use google-analytics-axi for")).toBe(true);
    expect(description).toContain("instead of");
  });

  it("ships in the npm package and is the only skill, with no root SKILL.md to shadow it", () => {
    const shipped = (pkg.files ?? []).some((entry) => entry === "skills" || skillPath.startsWith(join(repoRoot, entry)));
    expect(shipped).toBe(true);
    expect(existsSync(join(repoRoot, "SKILL.md"))).toBe(false);
    const skills = readdirSync(join(repoRoot, "skills"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .filter((entry) => existsSync(join(repoRoot, "skills", entry.name, "SKILL.md")))
      .map((entry) => entry.name);
    expect(skills).toEqual([pkg.name]);
  });

  it("mentions every registered command and nothing stale", () => {
    expect(COMMAND_NAMES.length).toBeGreaterThan(0);
    const mentioned = new Set(commandsMentioned());
    expect(COMMAND_NAMES.filter((command) => !mentioned.has(command))).toEqual([]);
    expect([...mentioned].filter((command) => !(COMMAND_NAMES as readonly string[]).includes(command))).toEqual([]);
  });

  it("documents the auth contract, the write gate and the raw escape hatch", () => {
    for (const required of ["GOOGLE_APPLICATION_CREDENTIALS", "GA_ACCESS_TOKEN", "auth login", "--confirm", "GA_READ_ONLY", "npx -y google-analytics-axi@latest", "google-analytics-axi resources", "google-analytics-axi api "]) {
      expect(raw, required).toContain(required);
    }
  });
});
