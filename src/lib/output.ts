/**
 * Output helpers shared by commands: the --json escape hatch, definitive
 * empty states (AXI principles 1 and 5), and stable list schemas (principle 2).
 */

import { compact } from "./coerce.js";

/** Mirrors axi-sdk-js's renderable contract: TOON object or passthrough string. */
export type AxiRenderable = string | Record<string, unknown>;

export function renderResult(output: Record<string, unknown>, json: boolean): AxiRenderable {
  if (json) {
    return JSON.stringify(output, null, 2);
  }
  return compact(output);
}

/**
 * Give every row the same keys (union across rows, missing cells as null) so
 * TOON keeps the compact tabular form instead of falling back to a list of
 * objects.
 */
export function stableRows(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const keys = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) keys.add(key);
  }
  const order = [...keys];
  return rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const key of order) {
      const value = row[key];
      out[key] = value === undefined ? null : value;
    }
    return out;
  });
}

/** Normalize a list body: stable row keys plus a definitive empty marker. */
export function listOutput(
  key: string,
  rows: Array<Record<string, unknown>>,
  emptyMessage: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    count: rows.length,
    [key]: stableRows(rows),
  };
  if (rows.length === 0) out["result"] = emptyMessage;
  return out;
}
