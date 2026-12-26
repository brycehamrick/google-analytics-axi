import { AxiError } from "axi-sdk-js";
/**
 * Local validation that mirrors the Admin API's documented rules, so a bad
 * name fails with exit 2 before any network call. Values are the same ones
 * google-analytics-mcp enforces (analytics_mcp/tools/admin/config.py).
 */
export const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;
export const LIMITS = {
    parameterName: 40,
    userParameterName: 24,
    displayName: 82,
    description: 150,
    annotationTitle: 60,
    annotationDescription: 150,
};
export function trimmed(values, name) {
    const raw = values[name];
    if (typeof raw !== "string")
        return undefined;
    const value = raw.trim();
    return value.length > 0 ? value : undefined;
}
/** Event / parameter name: letters, digits, underscores; starts with a letter. */
export function identifier(value, label, maxLength) {
    if (!NAME_PATTERN.test(value)) {
        throw new AxiError(`${label} must be letters, digits and underscores, starting with a letter, got: ${value}`, "VALIDATION_ERROR");
    }
    if (value.length > maxLength) {
        throw new AxiError(`${label} must be at most ${maxLength} characters (got ${value.length})`, "VALIDATION_ERROR");
    }
    return value;
}
export function maxText(value, label, maxLength) {
    if (value.length > maxLength) {
        throw new AxiError(`${label} must be at most ${maxLength} characters (got ${value.length})`, "VALIDATION_ERROR");
    }
    return value;
}
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** YYYY-MM-DD -> {year, month, day} (google.type.Date). */
export function googleDate(value, label) {
    const match = ISO_DATE.exec(value.trim());
    if (!match) {
        throw new AxiError(`${label} must be a YYYY-MM-DD date, got: ${value}`, "VALIDATION_ERROR");
    }
    const [, y, m, d] = match;
    const year = Number(y);
    const month = Number(m);
    const day = Number(d);
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
        throw new AxiError(`${label} is not a real calendar date: ${value}`, "VALIDATION_ERROR");
    }
    return { year, month, day };
}
export function dateOrder(start, end, startLabel, endLabel) {
    if (end < start) {
        throw new AxiError(`${endLabel} (${end}) must be on or after ${startLabel} (${start})`, "VALIDATION_ERROR");
    }
}
export function enumFlag(values, name, allowed, fallback) {
    const raw = trimmed(values, name);
    if (raw === undefined)
        return fallback;
    const upper = raw.toUpperCase();
    if (!allowed.includes(upper)) {
        throw new AxiError(`--${name} must be one of: ${allowed.join(", ")} (got: ${raw})`, "VALIDATION_ERROR");
    }
    return upper;
}
export function numberFlag(values, name) {
    const raw = trimmed(values, name);
    if (raw === undefined)
        return undefined;
    if (!/^-?\d+(\.\d+)?$/.test(raw)) {
        throw new AxiError(`--${name} must be a number, got: ${raw}`, "VALIDATION_ERROR");
    }
    return Number(raw);
}
export function currencyFlag(values, name) {
    const raw = trimmed(values, name);
    if (raw === undefined)
        return undefined;
    const upper = raw.toUpperCase();
    if (!/^[A-Z]{3}$/.test(upper)) {
        throw new AxiError(`--${name} must be an ISO 4217 currency code such as USD or EUR, got: ${raw}`, "VALIDATION_ERROR");
    }
    return upper;
}
