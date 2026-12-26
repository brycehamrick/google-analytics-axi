/**
 * Narrowing helpers shared by every command. Google payloads flow through
 * these so unknown shapes degrade to omitted fields instead of crashes.
 */
export function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function asRecord(value) {
    return isRecord(value) ? value : undefined;
}
export function asString(value) {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}
export function asNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
export function asBoolean(value) {
    return typeof value === "boolean" ? value : undefined;
}
export function asStringArray(value) {
    if (!Array.isArray(value))
        return undefined;
    return value.filter((item) => typeof item === "string" && item.length > 0);
}
export function asRecordArray(value) {
    if (!Array.isArray(value))
        return [];
    return value.filter((row) => isRecord(row));
}
/**
 * Google reports every number as a string ("123", "0.5"); integers that fit
 * safely come back as numbers so TOON stays compact, anything else as-is.
 */
export function numericOrString(value) {
    if (typeof value === "number")
        return Number.isFinite(value) ? value : undefined;
    if (typeof value !== "string" || value.length === 0)
        return undefined;
    if (!/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(value))
        return value;
    const n = Number(value);
    return Number.isSafeInteger(n) || !Number.isInteger(n) ? n : value;
}
/** Drop undefined values from a record so TOON output stays clean. */
export function compact(record) {
    const out = {};
    for (const [key, value] of Object.entries(record)) {
        if (value !== undefined)
            out[key] = value;
    }
    return out;
}
/** Read a dot-separated path from a nested record ("a.b.c" -> value). */
export function getPath(record, path) {
    let current = record;
    for (const segment of path.split(".")) {
        if (!isRecord(current))
            return undefined;
        current = current[segment];
    }
    return current;
}
