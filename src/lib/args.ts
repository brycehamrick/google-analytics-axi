import { parseArgs } from "node:util";
import { AxiError } from "axi-sdk-js";

/**
 * Shared flag parsing built on node:util parseArgs in strict mode.
 *
 * AXI principle 6: unknown flags fail loud as VALIDATION_ERROR (exit 2) with
 * the valid flag set for the command, and nothing ever prompts.
 */

export interface FlagDefinition {
  type: "string" | "boolean";
  /** Collect repeated occurrences into an array. string type only. */
  multiple?: boolean;
  short?: string;
}

export type FlagValues = Record<string, string | boolean | string[] | undefined>;

export interface ParsedFlags {
  values: FlagValues;
  positionals: string[];
}

type RawOption = { type: "string" | "boolean"; multiple?: boolean; short?: string };

function buildOptions(_commandPath: string, flags: Record<string, FlagDefinition>): Record<string, RawOption> {
  const options: Record<string, RawOption> = {};
  for (const [name, def] of Object.entries(flags)) {
    if (def.short && name.length === 1) {
      throw new Error(`internal: long flag ${name} must not be single-char`);
    }
    if (def.short) {
      if (flags[def.short]) {
        throw new Error(`internal: short flag -${def.short} collides with --${def.short}`);
      }
      const short: RawOption = { type: def.type };
      if (def.multiple) short.multiple = true;
      options[def.short] = short;
    }
    const option: RawOption = { type: def.type };
    if (def.multiple) option.multiple = true;
    options[name] = option;
  }
  return options;
}

export function validFlagsLine(commandPath: string, flags: Record<string, FlagDefinition>): string {
  const valid = Object.entries(flags)
    .map(([name, def]) => (def.type === "boolean" ? `--${name}` : `--${name} <${name}>`))
    .sort()
    .join(", ");
  return `Valid flags for ${commandPath}: ${valid || "(none)"}`;
}

export function parseFlags(
  argv: string[],
  commandPath: string,
  flags: Record<string, FlagDefinition>,
): ParsedFlags {
  try {
    const parsed = parseArgs({
      args: argv,
      options: buildOptions(commandPath, flags),
      strict: true,
      allowPositionals: true,
    });
    const values: FlagValues = {};
    for (const [key, value] of Object.entries(parsed.values)) {
      values[key] = value as string | boolean | string[] | undefined;
    }
    return { values, positionals: parsed.positionals };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.includes("Unknown option") ||
      message.includes("Option") ||
      codeOf(error) === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ||
      codeOf(error) === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE"
    ) {
      const hints = [validFlagsLine(commandPath, flags)];
      if (message.includes("ambiguous")) hints.push("When a value starts with - (e.g. a descending --order-by), write the flag as --order-by=-<field>");
      throw new AxiError(`${commandPath}: ${message}`, "VALIDATION_ERROR", hints);
    }
    throw new AxiError(`${commandPath}: ${message}`, "VALIDATION_ERROR");
  }
}

function codeOf(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function requireString(
  values: FlagValues,
  name: string,
  commandPath: string,
): string | undefined {
  const value = values[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AxiError(`--${name} requires a non-empty value`, "VALIDATION_ERROR", [
      `Run \`${commandPath} --help\` for usage`,
    ]);
  }
  return value.trim();
}

/** Like requireString, but the flag must be present. */
export function requiredString(
  values: FlagValues,
  name: string,
  commandPath: string,
): string {
  const value = requireString(values, name, commandPath);
  if (value === undefined) {
    throw new AxiError(`--${name} is required`, "VALIDATION_ERROR", [
      `Run \`${commandPath} --help\` for usage`,
    ]);
  }
  return value;
}

/** Comma-separated or repeated string flag -> trimmed, non-empty list. */
export function stringList(values: FlagValues, name: string): string[] {
  const value = values[name];
  if (value === undefined) return [];
  const parts = Array.isArray(value) ? value : [value];
  if (typeof parts[0] === "boolean") {
    throw new AxiError(`--${name} requires a value`, "VALIDATION_ERROR");
  }
  return parts
    .flatMap((part) => String(part).split(","))
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function requiredStringList(values: FlagValues, name: string, commandPath: string): string[] {
  const list = stringList(values, name);
  if (list.length === 0) {
    throw new AxiError(`--${name} is required`, "VALIDATION_ERROR", [
      `Run \`${commandPath} --help\` for usage`,
    ]);
  }
  return list;
}

export function optionalInt(
  values: FlagValues,
  name: string,
  opts: { min: number; max: number },
): number | undefined {
  const value = values[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) {
    throw new AxiError(`--${name} requires an integer, got: ${value}`, "VALIDATION_ERROR");
  }
  const n = Number(value.trim());
  if (n < opts.min || n > opts.max) {
    throw new AxiError(
      `--${name} must be between ${opts.min} and ${opts.max}, got: ${n}`,
      "VALIDATION_ERROR",
    );
  }
  return n;
}

export function optionalNumber(
  values: FlagValues,
  name: string,
  opts: { min?: number; max?: number },
): number | undefined {
  const value = values[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^-?\d+(\.\d+)?$/.test(value.trim())) {
    throw new AxiError(`--${name} requires a number, got: ${value}`, "VALIDATION_ERROR");
  }
  const n = Number(value.trim());
  if ((opts.min !== undefined && n < opts.min) || (opts.max !== undefined && n > opts.max)) {
    throw new AxiError(`--${name} is out of range, got: ${n}`, "VALIDATION_ERROR");
  }
  return n;
}

export function oneOf<T extends string>(
  values: FlagValues,
  name: string,
  allowed: readonly T[],
): T | undefined {
  const value = values[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new AxiError(
      `--${name} must be one of: ${allowed.join(", ")} (got: ${value})`,
      "VALIDATION_ERROR",
    );
  }
  return value as T;
}

/** Case-insensitive enum from a string flag (Google enums are UPPER_SNAKE). */
export function oneOfCI<T extends string>(
  values: FlagValues,
  name: string,
  allowed: readonly T[],
): T | undefined {
  const raw = requireString(values, name, `--${name}`);
  if (raw === undefined) return undefined;
  const upper = raw.toUpperCase();
  if (!(allowed as readonly string[]).includes(upper)) {
    throw new AxiError(`--${name} must be one of: ${allowed.join(", ")} (got: ${raw})`, "VALIDATION_ERROR");
  }
  return upper as T;
}

export function requirePositional(
  positionals: string[],
  index: number,
  label: string,
  commandPath: string,
): string {
  const value = positionals[index];
  if (value === undefined || value.trim().length === 0) {
    throw new AxiError(`${commandPath}: missing <${label}>`, "VALIDATION_ERROR", [
      `Run \`${commandPath} --help\` for usage`,
    ]);
  }
  return value.trim();
}

export function optionalPositional(positionals: string[], index: number): string | undefined {
  const value = positionals[index];
  return value === undefined || value.trim().length === 0 ? undefined : value.trim();
}

export function forbidExtraPositionals(
  positionals: string[],
  expected: number,
  commandPath: string,
): void {
  if (positionals.length > expected) {
    throw new AxiError(
      `${commandPath}: unexpected argument${positionals.length - expected > 1 ? "s" : ""}: ${positionals.slice(expected).join(" ")}`,
      "VALIDATION_ERROR",
      [`Run \`${commandPath} --help\` for usage`],
    );
  }
}

/** Gate mutations behind an explicit --confirm (single invocation, no memory). */
export function requireConfirm(
  values: FlagValues,
  commandPath: string,
  preview: string,
): void {
  if (values["confirm"] !== true) {
    throw new AxiError(
      `${commandPath} requires --confirm to proceed`,
      "VALIDATION_ERROR",
      [`Would ${preview}`, "Rerun with --confirm to apply"],
    );
  }
}

/**
 * Parse a JSON flag that must be an object. `allowArray` also accepts an
 * array (used for report bodies like funnel steps).
 */
export function parseJsonFlag(
  values: FlagValues,
  name: string,
  opts: { allowArray?: boolean } = {},
): Record<string, unknown> | unknown[] | undefined {
  const value = values[name];
  if (value === undefined) return undefined;
  const raw = typeof value === "string" ? value : undefined;
  if (raw === undefined) {
    throw new AxiError(`--${name} requires a JSON string`, "VALIDATION_ERROR");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AxiError(`--${name} must be valid JSON, got: ${raw.slice(0, 120)}`, "VALIDATION_ERROR");
  }
  if (isRecord(parsed)) return parsed;
  if (opts.allowArray && Array.isArray(parsed)) return parsed;
  throw new AxiError(
    `--${name} must be a JSON object${opts.allowArray ? " or array" : ""}, got: ${raw.slice(0, 120)}`,
    "VALIDATION_ERROR",
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const CONFIRM_FLAG: FlagDefinition = { type: "boolean" };
export const JSON_FLAG: FlagDefinition = { type: "boolean" };
export const FULL_FLAG: FlagDefinition = { type: "boolean" };

/** The flags every command shares. */
export function commonFlags(extra: Record<string, FlagDefinition> = {}): Record<string, FlagDefinition> {
  return { json: JSON_FLAG, ...extra };
}

/** Flags for a mutating subcommand: --confirm plus the shared ones. */
export function mutationFlags(extra: Record<string, FlagDefinition> = {}): Record<string, FlagDefinition> {
  return { confirm: CONFIRM_FLAG, json: JSON_FLAG, ...extra };
}
