import { AxiError } from "axi-sdk-js";
import { listOutput, renderResult } from "../lib/output.js";
import { compact, getPath } from "../lib/coerce.js";
import { stringList } from "../lib/args.js";
import { resolveProperty } from "../lib/property.js";
/**
 * Helpers shared by the Admin API resource families (key events, custom
 * dimensions/metrics, annotations, links, streams, audiences): the same
 * list/detail/mutation shape with 3-4 field rows, `--fields` for more, and
 * `help[]` next steps carrying the concrete property id.
 */
export const BIN = "google-analytics-axi";
export const ALL_PROPERTY = "<property>";
export const LIST_FLAGS = {
    json: { type: "boolean" },
    fields: { type: "string" },
    limit: { type: "string" },
    all: { type: "boolean" },
};
export const DETAIL_FLAGS = {
    json: { type: "boolean" },
    full: { type: "boolean" },
};
export function viewOptions(values) {
    return { json: values["json"] === true, fields: stringList(values, "fields") };
}
/**
 * Project an API object through the default columns plus any `--fields`
 * additions. Unknown field names fail loud with the valid set.
 */
export function rowOut(row, defaults, extras, requested, commandPath) {
    const out = {};
    for (const [key, path] of Object.entries(defaults)) {
        const value = getPath(row, path);
        out[key] = value === undefined ? null : value;
    }
    for (const name of requested) {
        const path = defaults[name] ?? extras[name];
        if (path === undefined) {
            const valid = [...Object.keys(defaults), ...Object.keys(extras)].sort().join(", ");
            throw new AxiError(`--fields: unknown field ${name}`, "VALIDATION_ERROR", [
                `${commandPath} --fields accepts: ${valid}`,
            ]);
        }
        const value = getPath(row, path);
        out[name] = value === undefined ? null : value;
    }
    return out;
}
export function fieldsLine(extras) {
    return `--fields adds columns: ${Object.keys(extras).sort().join(", ")}`;
}
/** Standard list output: count + rows (+ empty marker) + paging note. */
export function listResult(key, rows, emptyMessage, view, raw, help) {
    if (view.json)
        return renderResult(raw ?? { [key]: [] }, true);
    return renderResult({ ...listOutput(key, rows, emptyMessage), help }, false);
}
export function pagingHelp(args) {
    const help = [];
    if (!args.all && args.nextPageToken) {
        help.push(`More pages exist: rerun with --all or --limit ${Math.min((args.limit ?? 50) * 2, 200)}`);
    }
    return help;
}
/** Property from the positional (or GA_PROPERTY). Flags are validated first, so credentials are checked later. */
export function propertyArg(positionals, index, ctx, commandPath) {
    const positional = positionals[index];
    return resolveProperty(positional, ctx.config.defaultProperty, commandPath);
}
/** Fail loud on unknown --fields names before any network call. */
export function validateFields(fields, allowed, commandPath) {
    const unknown = fields.filter((name) => !allowed.includes(name));
    if (unknown.length > 0) {
        throw new AxiError(`--fields: unknown field ${unknown.join(", ")}`, "VALIDATION_ERROR", [
            `${commandPath} --fields accepts: ${allowed.join(", ")}`,
        ]);
    }
}
/** Optional second positional (resource id), validated as a plain id segment. */
export function idArg(positionals, index, label, commandPath) {
    const raw = positionals[index];
    if (raw === undefined || raw.trim().length === 0)
        return undefined;
    const value = raw.trim();
    const last = value.split("/").filter((segment) => segment.length > 0).pop() ?? value;
    if (!/^[A-Za-z0-9_-]+$/.test(last)) {
        throw new AxiError(`${commandPath}: <${label}> must be a resource id, got: ${raw}`, "VALIDATION_ERROR");
    }
    return last;
}
/** Required second positional. */
export function requiredIdArg(positionals, index, label, commandPath) {
    const id = idArg(positionals, index, label, commandPath);
    if (id === undefined) {
        throw new AxiError(`${commandPath}: missing <${label}>`, "VALIDATION_ERROR", [`Run \`${commandPath} --help\` for usage`]);
    }
    return id;
}
export function unknownSubcommand(family, sub, subs) {
    throw new AxiError(`unknown ${family} subcommand: ${sub}`, "VALIDATION_ERROR", [
        `Run \`${BIN} ${family} --help\` to see ${subs.join(", ")}`,
    ]);
}
/** Detail output with optional truncation of long text fields. */
export function detailResult(record, view, raw, help) {
    if (view.json)
        return renderResult(raw ?? record, true);
    return renderResult(compact({ ...record, help }), false);
}
