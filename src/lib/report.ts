import { AxiError } from "axi-sdk-js";
import { asRecordArray, asString, compact, numericOrString } from "./coerce.js";
import { describeDateRange, type DateRange } from "./dates.js";
import { parseWhere, type ParsedFilters } from "./where.js";

/**
 * Shared request building and response shaping for every Data API report.
 * Commands parse flags into these helpers; the API's parallel header/value
 * arrays are turned into keyed rows so TOON renders a compact table.
 */

export interface OrderBy {
  metric?: { metric_name: string };
  dimension?: { dimension_name: string; order_type?: string };
  desc: boolean;
}

/**
 * `--order-by <field>[ asc|desc]`, `--order-by -<field>` (descending) or
 * `--order-by none`. Without it, reports sort by the first metric descending
 * (the GA UI default) so the top rows are always the interesting ones.
 */
export function parseOrderBy(specs: readonly string[], known: { dimensions: readonly string[]; metrics: readonly string[] }): OrderBy[] | undefined {
  if (specs.length === 0) {
    const first = known.metrics[0];
    return first ? [{ metric: { metric_name: first }, desc: true }] : undefined;
  }
  if (specs.length > 1 && specs.some((spec) => spec.trim().toLowerCase() === "none")) {
    throw new AxiError("--order-by none cannot be combined with other order-by specs", "VALIDATION_ERROR");
  }
  if (specs.length === 1 && specs[0]!.trim().toLowerCase() === "none") return undefined;

  return specs.map((raw, index) => {
    const label = `--order-by #${index + 1}`;
    let spec = raw.trim();
    let desc: boolean | undefined;
    if (spec.startsWith("-")) {
      desc = true;
      spec = spec.slice(1).trim();
    }
    const parts = spec.split(/[\s:]+/).filter((part) => part.length > 0);
    if (parts.length === 0 || parts.length > 2) {
      throw new AxiError(`${label}: expected <field>[ asc|desc], got: ${raw}`, "VALIDATION_ERROR");
    }
    const field = parts[0]!;
    if (parts.length === 2) {
      const dir = parts[1]!.toLowerCase();
      if (dir !== "asc" && dir !== "desc") {
        throw new AxiError(`${label}: direction must be asc or desc, got: ${parts[1]}`, "VALIDATION_ERROR");
      }
      desc = dir === "desc";
    }
    if (known.metrics.includes(field)) return { metric: { metric_name: field }, desc: desc ?? false };
    if (known.dimensions.includes(field)) return { dimension: { dimension_name: field }, desc: desc ?? false };
    throw new AxiError(
      `${label}: ${field} is not among the requested dimensions (${known.dimensions.join(",") || "none"}) or metrics (${known.metrics.join(",") || "none"})`,
      "VALIDATION_ERROR",
      ["Order-by fields must also appear in --dimensions or --metrics"],
    );
  });
}

export interface RunRequestArgs {
  property: string;
  dimensions: string[];
  metrics: string[];
  dateRanges?: DateRange[];
  filters: ParsedFilters;
  orderBys?: OrderBy[];
  limit?: number;
  offset?: number;
  currencyCode?: string;
  returnPropertyQuota: boolean;
  /** Extra top-level request fields (conversionSpec, cohorts, ...). */
  extra?: Record<string, unknown>;
}

export function buildRunRequest(args: RunRequestArgs): Record<string, unknown> {
  const body: Record<string, unknown> = {
    dimensions: args.dimensions.map((name) => ({ name })),
    metrics: args.metrics.map((name) => ({ name })),
  };
  if (args.dateRanges && args.dateRanges.length > 0) body["dateRanges"] = args.dateRanges;
  if (args.filters.dimensionFilter) body["dimensionFilter"] = args.filters.dimensionFilter;
  if (args.filters.metricFilter) body["metricFilter"] = args.filters.metricFilter;
  if (args.orderBys && args.orderBys.length > 0) body["orderBys"] = args.orderBys;
  if (args.limit !== undefined) body["limit"] = args.limit;
  if (args.offset) body["offset"] = args.offset;
  if (args.currencyCode) body["currencyCode"] = args.currencyCode;
  if (args.returnPropertyQuota) body["returnPropertyQuota"] = true;
  return { ...body, ...(args.extra ?? {}) };
}

/** Validate an ISO 4217 currency code flag. */
export function parseCurrencyCode(raw: string | undefined, label: string): string | undefined {
  if (raw === undefined) return undefined;
  const upper = raw.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(upper)) {
    throw new AxiError(`${label} must be an ISO 4217 code such as USD or EUR, got: ${raw}`, "VALIDATION_ERROR");
  }
  return upper;
}

function valuesOf(row: Record<string, unknown>, key: string): string[] {
  return asRecordArray(row[key]).map((cell) => asString(cell["value"]) ?? "");
}

/** Shape a propertyQuota block into `{consumed, remaining}` per dimension. */
export function shapeQuota(quota: Record<string, unknown> | undefined, help: string[] = []): Record<string, unknown> | undefined {
  if (!quota) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(quota)) {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const entry = value as Record<string, unknown>;
      out[key] = compact({ consumed: entry["consumed"], remaining: entry["remaining"] });
    }
  }
  return Object.keys(out).length > 0 ? { ...out, ...(help.length > 0 ? { help } : {}) } : undefined;
}

export interface ReportSummary {
  rowCount?: number;
  rowsReturned: number;
  sampled: boolean;
  sampledPercent?: number;
  dataLossFromOtherRow?: boolean;
  schemaRestrictionReason?: string;
}

export function reportSummary(body: Record<string, unknown>): ReportSummary {
  const sampling = asRecordArray(body["samplingMetadatas"]);
  const first = sampling[0];
  const read = first ? Number(first["samplesReadCount"]) : NaN;
  const space = first ? Number(first["samplingSpaceSize"]) : NaN;
  const metadata = body["metadata"];
  const meta = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Record<string, unknown>) : undefined;
  const restriction = meta ? asRecordArray(meta["schemaRestrictionResponse"]) : [];
  const firstRestriction = restriction[0];
  return compact({
    rowCount: typeof body["rowCount"] === "number" ? (body["rowCount"] as number) : undefined,
    rowsReturned: asRecordArray(body["rows"]).length,
    sampled: first !== undefined,
    sampledPercent: Number.isFinite(read) && Number.isFinite(space) && space > 0 ? Math.round((read / space) * 1000) / 10 : undefined,
    dataLossFromOtherRow: meta?.["dataLossFromOtherRow"] === true ? true : undefined,
    schemaRestrictionReason: firstRestriction ? asString(firstRestriction["reason"]) : undefined,
  }) as unknown as ReportSummary;
}

/**
 * Turn runReport / runRealtimeReport output into keyed rows plus totals.
 * `--json` callers get the raw body instead; this is the TOON view.
 */
export function shapeReportRows(body: Record<string, unknown>): { rows: Array<Record<string, unknown>>; totals: Array<Record<string, unknown>> } {
  const dimensionHeaders = asRecordArray(body["dimensionHeaders"]).map((header) => asString(header["name"]) ?? "dimension");
  const metricHeaders = asRecordArray(body["metricHeaders"]).map((header) => asString(header["name"]) ?? "metric");

  const rows = asRecordArray(body["rows"]).map((row) => {
    const dims = valuesOf(row, "dimensionValues");
    const metrics = valuesOf(row, "metricValues");
    const out: Record<string, unknown> = {};
    dimensionHeaders.forEach((name, index) => {
      out[name] = dims[index] ?? null;
    });
    metricHeaders.forEach((name, index) => {
      out[name] = numericOrString(metrics[index]);
    });
    return out;
  });

  const totals = asRecordArray(body["totals"]).map((total, index) => {
    const metrics = valuesOf(total, "metricValues");
    const dims = valuesOf(total, "dimensionValues");
    const out: Record<string, unknown> = {};
    if (dims.length > 0 && dims[0]) out["date_range"] = dims[0];
    else if (index > 0) out["date_range"] = `date_range_${index}`;
    metricHeaders.forEach((name, i) => {
      out[name] = numericOrString(metrics[i]);
    });
    return out;
  });
  // A single range needs no date_range label.
  if (totals.length === 1) delete totals[0]!["date_range"];

  return { rows, totals };
}

export function reportHelp(args: {
  commandPath: string;
  property: string;
  rowCount?: number;
  rowsReturned: number;
  limit: number | undefined;
  offset: number | undefined;
  sampled: boolean;
}): string[] {
  const help: string[] = [];
  const { commandPath, property, rowCount, rowsReturned, limit, offset, sampled } = args;
  if (rowsReturned === 0) {
    help.push("No rows matched: widen the date range, drop --where conditions, or check the property id");
    return help;
  }
  if (rowCount !== undefined && limit !== undefined && offset !== undefined && offset + rowsReturned < rowCount) {
    help.push(`Page through with --offset ${offset + rowsReturned} (or a larger --limit, max 250000)`);
  }
  if (sampled) {
    help.push("Results are sampled: narrow the date range or use `--metrics` with lower-cardinality dimensions for exact numbers");
  }
  help.push(`Run \`${commandPath} ${property} ...\` with other --dimensions / --metrics to slice differently`);
  return help;
}

export function funnelShape(body: Record<string, unknown>): Record<string, unknown> {
  const vizRows = asRecordArray((body["funnelVisualization"] as Record<string, unknown> | undefined)?.["rows"]);
  const steps: Array<Record<string, unknown>> = [];
  let firstUsers: number | undefined;
  for (const row of vizRows) {
    const dims = valuesOf(row, "dimensionValues");
    const metric = valuesOf(row, "metricValues")[0];
    const stepName = dims[0] ?? "step";
    const kind = dims[1] ?? "";
    const users = Number(metric);
    if (kind === "COMPLETED" || kind === "completed") {
      const entry = steps.find((step) => step["name"] === stepName);
      if (entry) entry["users"] = numericOrString(metric);
      else steps.push({ step: steps.length + 1, name: stepName, users: numericOrString(metric) });
      firstUsers ??= users;
      const current = steps.find((step) => step["name"] === stepName)!;
      current["completion_pct"] = Number.isFinite(users) && firstUsers ? Math.round((users / firstUsers) * 1000) / 10 : null;
    } else if (kind === "ABANDONED" || kind === "abandoned") {
      const entry = steps.find((step) => step["name"] === stepName);
      if (entry) {
        entry["abandoned"] = numericOrString(metric);
        const completed = Number(entry["users"]);
        entry["abandon_pct"] = Number.isFinite(completed) && completed > 0 ? Math.round((users / completed) * 1000) / 10 : null;
      } else {
        steps.push({ step: steps.length + 1, name: stepName, abandoned: numericOrString(metric) });
      }
    }
  }

  const out: Record<string, unknown> = { steps };
  const table = body["funnelTable"];
  if (table && typeof table === "object" && !Array.isArray(table)) {
    const tableRecord = table as Record<string, unknown>;
    const breakdownDim = asString(tableRecord["breakdownDimension"]);
    const tableRows = asRecordArray(tableRecord["rows"]);
    if (breakdownDim && tableRows.length > 0) {
      const byBreakdown = tableRows.map((row) => {
        const breakdownValues = valuesOf(row, "dimensionValues");
        const entry: Record<string, unknown> = { [breakdownDim]: breakdownValues[0] ?? null };
        const segments = asRecordArray(row["segmentBreakdowns"]);
        segments.forEach((segment, segmentIndex) => {
          const users = valuesOf(segment, "metricValues")[0];
          entry[`step_${segmentIndex + 1}`] = numericOrString(users);
        });
        return entry;
      });
      out[`by_${breakdownDim}`] = byBreakdown;
    }
  }
  return out;
}

/**
 * Pivot output: one column per (metric x column-dimension combination),
 * labelled `metric|value` (several column dimensions join with commas).
 */
export function pivotShape(
  body: Record<string, unknown>,
  columnDimensions: readonly string[],
): { rows: Array<Record<string, unknown>>; columns: string[] } {
  const dimensionHeaders = asRecordArray(body["dimensionHeaders"]).map((header) => asString(header["name"]) ?? "dimension");
  const metricHeaders = asRecordArray(body["metricHeaders"]).map((header) => asString(header["name"]) ?? "metric");
  const pivots = asRecordArray(body["pivotHeaders"]);

  // columns[p][c] is the label for pivot p, column c.
  const pivotColumns = pivots.map((pivot) =>
    asRecordArray(pivot["pivotDimensionHeaders"]).map((header) => {
      const values = asRecordArray(header["fieldValues"]).map((value) => asString(value["value"]) ?? "");
      return values.join(",");
    }),
  );
  const columns: string[] = [];
  for (const labels of pivotColumns) {
    for (const metric of metricHeaders) {
      for (const label of labels) columns.push(label ? `${metric}|${label}` : metric);
    }
  }

  const rows = asRecordArray(body["rows"]).map((row) => {
    const dims = valuesOf(row, "dimensionValues");
    const out: Record<string, unknown> = {};
    dimensionHeaders.forEach((name, index) => {
      out[name] = dims[index] ?? null;
    });
    asRecordArray(row["metricValues"]).forEach((metricValue, metricIndex) => {
      const metric = metricHeaders[metricIndex] ?? `metric_${metricIndex}`;
      asRecordArray(metricValue["pivotHeaders"]).forEach((pivotEntry, pivotIndex) => {
        const labels = pivotColumns[pivotIndex] ?? [];
        asRecordArray(pivotEntry["pivotColumnHeaderEntries"]).forEach((entry, columnIndex) => {
          const label = labels[columnIndex] ?? "";
          const value = valuesOf(entry, "metricValues")[0];
          out[label ? `${metric}|${label}` : metric] = numericOrString(value);
        });
      });
    });
    return out;
  });

  return {
    rows,
    columns: columns.length > 0 ? columns : [...columnDimensions],
  };
}

export { describeDateRange, parseWhere };
