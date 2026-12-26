import { AxiError } from "axi-sdk-js";

/**
 * Google Analytics resource names: `properties/123456789`, `accounts/123`.
 * Ids stay strings (the API convention) so nothing is lost to Number.
 */

export interface ResourceRef {
  id: string;
  name: string;
}

export function parseResourceId(raw: string, kind: "properties" | "accounts", label: string): ResourceRef {
  const value = raw.trim().replace(/^properties\//i, `${kind}/`).replace(/\/+$/, "");
  const numericPart = value.toLowerCase().startsWith(`${kind}/`) ? value.slice(kind.length + 1) : value;
  if (!/^\d+$/.test(numericPart)) {
    throw new AxiError(
      `${label} must be a numeric ${kind === "properties" ? "property" : "account"} id or ${kind}/<id>, got: ${raw}`,
      "VALIDATION_ERROR",
      [`Run \`google-analytics-axi ${kind}\` to list the ids you can access`],
    );
  }
  return { id: numericPart, name: `${kind}/${numericPart}` };
}

export function parsePropertyRef(raw: string, label = "--property"): ResourceRef {
  return parseResourceId(raw, "properties", label);
}

export function parseAccountRef(raw: string, label = "<account>"): ResourceRef {
  return parseResourceId(raw, "accounts", label);
}

/**
 * Resolve the property a command targets: a positional id wins, then the
 * GA_PROPERTY default. Fails with both routes spelled out when neither is set.
 */
export function resolveProperty(
  positional: string | undefined,
  defaultProperty: string | undefined,
  commandPath: string,
): ResourceRef {
  if (positional !== undefined) return parsePropertyRef(positional, "<property>");
  if (defaultProperty !== undefined) return parsePropertyRef(defaultProperty, "GA_PROPERTY");
  throw new AxiError(`${commandPath} needs a property`, "VALIDATION_ERROR", [
    "Pass the numeric id: ... <property-id>  (or properties/<id>)",
    "Or set a default: export GA_PROPERTY=<property-id>",
    "Run `google-analytics-axi accounts` to list properties you can access",
  ]);
}

/** Last path segment of a resource name (`properties/1/keyEvents/2` -> `2`). */
export function resourceIdFromName(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const last = name.split("/").filter((segment) => segment.length > 0).pop();
  return last && last.length > 0 ? last : undefined;
}

/** Resource name from any of: bare id, `properties/<id>` or a full sub-resource name. */
export function propertyNameOf(ref: ResourceRef): string {
  return ref.name;
}
