import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The shipped executable: shebang, fast version path, help discovery, strict
 * exit codes (flags before credentials), and the unauthenticated home view.
 * Runs with every Google credential source removed so nothing can reach the
 * network - including the gcloud ADC file and the auth login cache.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bin = join(root, "bin/google-analytics-axi.js");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string; bin: Record<string, string>; engines: { node: string }; files: string[] };

let sandbox: string;

interface SpawnResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "ga-axi-cli-"));
});
afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

function ga(args: string[], env: Record<string, string | undefined> = {}): SpawnResult {
  const isolated: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(sandbox, "home"),
    CLOUDSDK_CONFIG: join(sandbox, "gcloud"),
    GA_CONFIG_DIR: join(sandbox, "config"),
    GA_CACHE_DIR: join(sandbox, "cache"),
    XDG_CONFIG_HOME: join(sandbox, "xdg-config"),
    XDG_CACHE_HOME: join(sandbox, "xdg-cache"),
  };
  for (const key of ["GOOGLE_APPLICATION_CREDENTIALS", "GA_ACCESS_TOKEN", "GA_PROPERTY", "GA_READ_ONLY", "GA_SCOPES", "GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "GA_USE_METADATA", "GCE_METADATA_HOST"]) delete isolated[key];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete isolated[key];
    else isolated[key] = value;
  }
  return spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env: isolated, timeout: 60_000 });
}

describe("google-analytics-axi executable", () => {
  it("is a compliant node script wired to the package", () => {
    const source = readFileSync(bin, "utf8");
    expect(source.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(source).toContain("tryFastPath");
    expect(statSync(bin).mode & 0o111).toBeTruthy();
    expect(pkg.bin["google-analytics-axi"]).toBe("bin/google-analytics-axi.js");
    expect(pkg.engines.node).toBe(">=20");
    expect(pkg.files).toEqual(expect.arrayContaining(["bin", "dist", "skills", "README.md", "LICENSE"]));
  });

  it("answers --version through the fast path", () => {
    for (const flag of ["--version", "-v", "-V"]) {
      const result = ga([flag]);
      expect(result.stdout.trim(), flag).toBe(pkg.version);
      expect(result.status, flag).toBe(0);
    }
  });

  it("prints top-level help with every command, the auth contract and the MCP parity note", () => {
    const result = ga(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("google-analytics-axi - Google Analytics for agents");
    for (const command of ["accounts ...", "properties ...", "key-events ...", "custom-dimensions ...", "custom-metrics ...", "annotations ...", "google-ads-links ...", "data-streams ...", "audiences ...", "metadata <property>", "reports ...", "resources [text]", "api <m>", "auth status|login|logout", "setup hooks|status|remove"]) {
      expect(result.stdout, command).toContain(command);
    }
    expect(result.stdout).toContain("GOOGLE_APPLICATION_CREDENTIALS");
    expect(result.stdout).toContain("GA_ACCESS_TOKEN");
    expect(result.stdout).toContain("--confirm");
    expect(result.stdout).toContain("google-analytics-mcp");
    expect(result.stderr).toBe("");
  });

  it("shows help for every command's --help, including aliases", () => {
    // Aliases show their canonical family's help (which names the alias).
    const aliases: Record<string, string> = { "ads-links": "google-ads-links", report: "reports" };
    for (const command of ["accounts", "properties", "key-events", "custom-dimensions", "custom-metrics", "annotations", "google-ads-links", "ads-links", "data-streams", "audiences", "metadata", "reports", "report", "resources", "api", "auth", "setup"]) {
      const result = ga([command, "--help"]);
      expect(result.status, command).toBe(0);
      expect(result.stdout, command).toContain(`google-analytics-axi ${aliases[command] ?? command} -`);
      expect(result.stdout.toLowerCase(), command).toContain("examples:");
    }
    expect(ga(["ads-links", "--help"]).stdout).toContain("alias: ads-links");
    expect(ga(["report", "--help"]).stdout).toContain("`report` is an alias");
    for (const [command, sub] of [
      ["reports", "run"],
      ["reports", "realtime"],
      ["reports", "funnel"],
      ["reports", "conversions"],
      ["reports", "pivot"],
      ["reports", "compatibility"],
      ["reports", "quota"],
      ["key-events", "create"],
      ["annotations", "create"],
      ["properties", "update"],
      ["auth", "login"],
    ]) {
      const result = ga([command, sub, "--help"]);
      expect(result.status, `${command} ${sub}`).toBe(0);
      expect(result.stdout, `${command} ${sub}`).toContain(`google-analytics-axi ${command} -`);
    }
  });

  it("uses exit 2 for usage errors and exit 1 for runtime/auth errors, writing errors to stdout", () => {
    expect(ga(["frobnicate"]).status).toBe(2);
    expect(ga(["reports", "frobnicate"]).status).toBe(2);
    expect(ga(["key-events", "list", "--nope", "1"]).status).toBe(2);
    expect(ga(["reports", "run", "1", "--dimensions", "date", "--metrics", "sessions", "--limit", "x"]).status).toBe(2);
    expect(ga(["reports", "run", "1", "--dimensions", "date"]).status).toBe(2);
    expect(ga(["key-events", "create", "1", "--event", "bad name", "--confirm"]).status).toBe(2);
    expect(ga(["api", "get", "admin/accountSummaries"]).status).toBe(2);

    const auth = ga(["accounts", "list"]);
    expect(auth.status).toBe(1);
    expect(auth.stdout).toContain("AUTH_REQUIRED");
    expect(auth.stdout).toContain("GOOGLE_APPLICATION_CREDENTIALS");
    expect(auth.stderr).toBe("");

    const missingKey = ga(["accounts"], { GOOGLE_APPLICATION_CREDENTIALS: "/definitely/missing.json" });
    expect(missingKey.status).toBe(2);
    expect(missingKey.stdout).toContain("not found");

    const readOnly = ga(["key-events", "create", "1", "--event", "purchase", "--confirm"], { GA_ACCESS_TOKEN: "x".repeat(40), GA_READ_ONLY: "true" });
    expect(readOnly.status).toBe(2);
    expect(readOnly.stdout).toContain("GA_READ_ONLY");
  });

  it("renders an unauthenticated home view with setup guidance and no network", () => {
    const result = ga([]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("description:");
    expect(result.stdout).toContain("auth: none");
    expect(result.stdout).toContain("GOOGLE_APPLICATION_CREDENTIALS");
    expect(result.stdout).toContain("setup hooks");
    expect(result.stdout).not.toContain("properties[");
  });

  it("auth status reports the credential method from the environment without printing the token", () => {
    const token = "ya29.fake-token-for-tests-0123456789";
    const result = ga(["auth", "status"], { GA_ACCESS_TOKEN: token });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("method: access-token");
    expect(result.stdout).toContain("not applicable (static token)");
    expect(result.stdout).not.toContain(token);
    const both = ga(["auth", "status"], { GA_ACCESS_TOKEN: token, GOOGLE_APPLICATION_CREDENTIALS: "/x.json" });
    expect(both.status).toBe(2);
    expect(both.stdout).toContain("not both");
  });

  it("lists resources and catalog detail without credentials or network", () => {
    const overview = ga(["resources"]);
    expect(overview.status).toBe(0);
    expect(overview.stdout).toContain("methods: 248");
    expect(overview.stdout).toContain("properties.keyEvents");
    const detail = ga(["resources", "keyEvents"]);
    expect(detail.status).toBe(0);
    expect(detail.stdout).toContain("google-analytics-axi key-events list <property>");
    const method = ga(["resources", "--method", "analyticsadmin.properties.audiences.create"]);
    expect(method.status).toBe(0);
    expect(method.stdout).toContain("request_fields");
  });

  it("validates report flags before asking for credentials, and scopes before network", () => {
    const bad = ga(["reports", "run", "1", "--dimensions", "date", "--metrics", "sessions", "--where", "nope=1"]);
    expect(bad.status).toBe(2);
    expect(bad.stdout).toContain("not among the requested");
    const scope = ga(["reports", "run", "1", "--dimensions", "date", "--metrics", "sessions"], { GA_SCOPES: "https://www.googleapis.com/auth/drive" });
    expect(scope.status).toBe(1); // valid scope list, so it proceeds to the network and fails to mint
    expect(scope.stdout).toMatch(/AUTH_REQUIRED|NETWORK_ERROR|API_ERROR/);
  });

  it("reports hook status without writing", () => {
    const result = ga(["setup", "status"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("hooks:");
    expect(result.stdout).toContain("claude_code");
  });
});
