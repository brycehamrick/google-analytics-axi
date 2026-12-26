import { AxiError } from "axi-sdk-js";

/**
 * Friendly `--where` conditions compiled to Data API FilterExpressions.
 *
 *   country=US                 string EXACT (IN_LIST with [a,b]: medium=[cpc,organic])
 *   eventName=~purchase        CONTAINS      =^ begins with      =$ ends with
 *   source!=google             NOT           (also !=~, !=^, !=$, !=[...])
 *   eventCount>100             numeric GT / >= / < / <= ; eventCount=10 numeric EQUAL
 *   purchaseRevenue=10..25     BETWEEN       pagePath=@empty  /  pagePath!=@empty
 *   audienceId="123"           a double-quoted value is always a string match
 *
 * Repeat the flag to AND conditions. Each condition is routed by field name:
 * a requested metric goes to metricFilter, anything else to dimensionFilter,
 * and an unknown field fails locally with exit 2.
 */

export interface ParsedFilters {
  dimensionFilter?: Record<string, unknown>;
  metricFilter?: Record<string, unknown>;
}

const OPERATORS = ["!=", ">=", "<=", "=~", "=^", "=$", "==", "="] as const;
type Operator = (typeof OPERATORS)[number] | ">" | "<";

interface Condition {
  field: string;
  operator: Operator;
  value: string;
}

function splitCondition(raw: string, index: number): Condition {
  const label = `--where #${index + 1}`;
  const expr = raw.trim();
  if (expr.length === 0) {
    throw new AxiError(`${label} is empty`, "VALIDATION_ERROR");
  }
  let op: Operator | undefined;
  let at = -1;
  for (const candidate of OPERATORS) {
    const found = expr.indexOf(candidate);
    if (found > 0 && (at === -1 || found < at || (found === at && candidate.length > 1))) {
      op = candidate;
      at = found;
    }
  }
  if (op === undefined) {
    for (const candidate of [">", "<"] as const) {
      const found = expr.indexOf(candidate);
      if (found > 0 && at === -1) {
        op = candidate;
        at = found;
      }
    }
  }
  if (op === undefined) {
    throw new AxiError(`${label}: expected <field><op><value>, got: ${expr}`, "VALIDATION_ERROR", [
      "Operators: = == != =~ (contains) =^ (begins with) =$ (ends with) > >= < <=  and =[a,b] for lists",
    ]);
  }
  const field = expr.slice(0, at).trim();
  const value = expr.slice(at + op.length).trim();
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(field)) {
    throw new AxiError(`${label}: field name must be an API name (letters, digits, _), got: ${field}`, "VALIDATION_ERROR", [
      "Run `google-analytics-axi metadata <property>` to list valid dimension and metric names",
    ]);
  }
  if (value.length === 0) {
    throw new AxiError(`${label}: ${field}${op} needs a value`, "VALIDATION_ERROR");
  }
  return { field, operator: op === "==" ? "=" : op, value };
}

function numericValue(raw: string): Record<string, unknown> {
  if (!/^-?\d+(\.\d+)?$/.test(raw)) {
    throw new AxiError(`numeric comparison needs a number, got: ${raw}`, "VALIDATION_ERROR");
  }
  return raw.includes(".") ? { double_value: Number(raw) } : { int64_value: raw };
}

function stringFilter(matchType: string, value: string, ignoreCase: boolean): Record<string, unknown> {
  return { match_type: matchType, value, case_sensitive: !ignoreCase };
}

function positiveFilter(cond: Condition, ignoreCase: boolean): Record<string, unknown> {
  const { field, operator, value } = cond;
  if (value === "@empty") {
    if (operator !== "=") {
      throw new AxiError(`@empty only applies to = and != (got ${field}${operator}@empty)`, "VALIDATION_ERROR");
    }
    return { filter: { field_name: field, empty_filter: {} } };
  }
  switch (operator) {
    case "=": {
      // A double-quoted value is always a string match, even when numeric.
      const quoted = /^"(.*)"$/.exec(value);
      if (quoted) {
        return { filter: { field_name: field, string_filter: stringFilter("EXACT", quoted[1]!, ignoreCase) } };
      }
      const list = /^\[(.*)\]$/.exec(value);
      if (list) {
        const values = list[1]!.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
        if (values.length === 0) {
          throw new AxiError(`${field}=[...] needs at least one value`, "VALIDATION_ERROR");
        }
        return { filter: { field_name: field, in_list_filter: { values, case_sensitive: !ignoreCase } } };
      }
      const between = /^(-?\d+(?:\.\d+)?)\.\.(-?\d+(?:\.\d+)?)$/.exec(value);
      if (between) {
        return {
          filter: {
            field_name: field,
            between_filter: { from_value: numericValue(between[1]!), to_value: numericValue(between[2]!) },
          },
        };
      }
      if (/^-?\d+(\.\d+)?$/.test(value)) {
        return { filter: { field_name: field, numeric_filter: { operation: "EQUAL", value: numericValue(value) } } };
      }
      return { filter: { field_name: field, string_filter: stringFilter("EXACT", value, ignoreCase) } };
    }
    case "=~":
      return { filter: { field_name: field, string_filter: stringFilter("CONTAINS", value, ignoreCase) } };
    case "=^":
      return { filter: { field_name: field, string_filter: stringFilter("BEGINS_WITH", value, ignoreCase) } };
    case "=$":
      return { filter: { field_name: field, string_filter: stringFilter("ENDS_WITH", value, ignoreCase) } };
    case ">":
      return { filter: { field_name: field, numeric_filter: { operation: "GREATER_THAN", value: numericValue(value) } } };
    case ">=":
      return { filter: { field_name: field, numeric_filter: { operation: "GREATER_THAN_OR_EQUAL", value: numericValue(value) } } };
    case "<":
      return { filter: { field_name: field, numeric_filter: { operation: "LESS_THAN", value: numericValue(value) } } };
    case "<=":
      return { filter: { field_name: field, numeric_filter: { operation: "LESS_THAN_OR_EQUAL", value: numericValue(value) } } };
    default:
      throw new AxiError(`unsupported operator ${operator} for ${field}`, "VALIDATION_ERROR");
  }
}

function expressionFor(cond: Condition, ignoreCase: boolean): Record<string, unknown> {
  if (cond.operator.startsWith("!=")) {
    const inner = positiveFilter({ ...cond, operator: cond.operator.slice(1) as Condition["operator"] }, ignoreCase);
    return { not_expression: inner };
  }
  return positiveFilter(cond, ignoreCase);
}

function andGroup(expressions: Array<Record<string, unknown>>): Record<string, unknown> | undefined {
  if (expressions.length === 0) return undefined;
  if (expressions.length === 1) return expressions[0];
  return { and_group: { expressions } };
}

/**
 * Compile `--where` conditions plus optional raw JSON filters into the two
 * FilterExpression slots the Data API accepts.
 */
export function parseWhere(
  expressions: readonly string[],
  known: { dimensions: readonly string[]; metrics: readonly string[] },
  opts: { ignoreCase?: boolean; dimensionFilter?: Record<string, unknown>; metricFilter?: Record<string, unknown> } = {},
): ParsedFilters {
  const ignoreCase = opts.ignoreCase === true;
  const dimensions: Array<Record<string, unknown>> = [];
  const metrics: Array<Record<string, unknown>> = [];

  expressions.forEach((raw, index) => {
    const cond = splitCondition(raw, index);
    const isMetric = known.metrics.includes(cond.field);
    const isDimension = known.dimensions.includes(cond.field);
    if (!isMetric && !isDimension) {
      throw new AxiError(
        `--where field ${cond.field} is not among the requested dimensions (${known.dimensions.join(",") || "none"}) or metrics (${known.metrics.join(",") || "none"})`,
        "VALIDATION_ERROR",
        ["Add the field to --dimensions or --metrics, or check its API name with `google-analytics-axi metadata <property>`"],
      );
    }
    (isMetric ? metrics : dimensions).push(expressionFor(cond, ignoreCase));
  });

  if (opts.dimensionFilter) dimensions.unshift(opts.dimensionFilter);
  if (opts.metricFilter) metrics.unshift(opts.metricFilter);

  const dimensionFilter = andGroup(dimensions);
  const metricFilter = andGroup(metrics);
  return {
    ...(dimensionFilter ? { dimensionFilter } : {}),
    ...(metricFilter ? { metricFilter } : {}),
  };
}
