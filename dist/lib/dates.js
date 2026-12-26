import { AxiError } from "axi-sdk-js";
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RELATIVE_TOKENS = new Set(["today", "yesterday"]);
export function describeDateRange(range) {
    const span = range.startDate === range.endDate ? range.startDate : `${range.startDate}..${range.endDate}`;
    return range.name ? `${range.name}=${span}` : span;
}
/** Convert a relative token to a concrete ISO date relative to `today`. */
export function resolveDateToken(token, today, label) {
    const lower = token.toLowerCase();
    if (lower === "today")
        return isoDate(today);
    if (lower === "yesterday")
        return isoDate(addDays(today, -1));
    const daysAgo = /^(\d+)daysago$/.exec(lower);
    if (daysAgo)
        return isoDate(addDays(today, -Number(daysAgo[1])));
    if (ISO_DATE.test(token)) {
        if (Number.isNaN(Date.parse(`${token}T00:00:00Z`)) || isoDate(new Date(`${token}T00:00:00Z`)) !== token) {
            throw new AxiError(`${label}: invalid date ${token} (expected YYYY-MM-DD)`, "VALIDATION_ERROR");
        }
        return token;
    }
    throw new AxiError(`${label}: unrecognized date token ${token}`, "VALIDATION_ERROR", ["Use YYYY-MM-DD, today, yesterday, NdaysAgo, Nd (e.g. 7d), or start..end"]);
}
export function isoDate(date) {
    return date.toISOString().slice(0, 10);
}
export function addDays(date, days) {
    const next = new Date(date.getTime());
    next.setUTCDate(next.getUTCDate() + days);
    return next;
}
function daysBetween(start, end) {
    return Math.round((end.getTime() - start.getTime()) / 86_400_000);
}
function parseIso(token) {
    return new Date(`${token}T00:00:00Z`);
}
function parseSpec(raw, index) {
    const label = `--date-range #${index + 1}`;
    let spec = raw.trim();
    if (spec.length === 0) {
        throw new AxiError(`${label} is empty`, "VALIDATION_ERROR");
    }
    let name;
    const eq = spec.indexOf("=");
    if (eq > 0) {
        name = spec.slice(0, eq).trim();
        spec = spec.slice(eq + 1).trim();
        if (!/^[A-Za-z0-9_]+$/.test(name) || spec.length === 0) {
            throw new AxiError(`${label}: expected name=start..end, got: ${raw}`, "VALIDATION_ERROR");
        }
    }
    // Last-N-days shortcuts: 7d, 30d, 90days, 1day -> GA UI "Last N days".
    const lastN = /^(\d+)d(ays?)?$/i.exec(spec);
    if (lastN) {
        const n = Number(lastN[1]);
        if (n < 1 || n > 3650) {
            throw new AxiError(`${label}: N in Nd must be between 1 and 3650, got: ${n}`, "VALIDATION_ERROR");
        }
        return { startDate: n === 1 ? "today" : `${n - 1}daysAgo`, endDate: "today", ...(name ? { name } : {}) };
    }
    if (!spec.includes("..")) {
        // Single day: today | yesterday | NdaysAgo | YYYY-MM-DD
        const lower = spec.toLowerCase();
        const daysAgo = /^(\d+)daysago$/.exec(lower);
        if (RELATIVE_TOKENS.has(lower) || daysAgo || ISO_DATE.test(spec)) {
            const token = daysAgo ? `${Number(daysAgo[1])}daysAgo` : lower;
            if (ISO_DATE.test(spec))
                resolveDateToken(spec, new Date(0), label); // validates the calendar date
            return { startDate: token, endDate: token, ...(name ? { name } : {}) };
        }
        throw new AxiError(`${label}: unrecognized date range ${spec}`, "VALIDATION_ERROR", ["Use YYYY-MM-DD, today, yesterday, NdaysAgo, Nd (e.g. 7d), or start..end"]);
    }
    const [startRaw, endRaw, ...rest] = spec.split("..");
    if (rest.length > 0 || startRaw === undefined || endRaw === undefined || !startRaw || !endRaw) {
        throw new AxiError(`${label}: expected start..end, got: ${raw}`, "VALIDATION_ERROR");
    }
    const start = normalizeToken(startRaw.trim(), label);
    const end = normalizeToken(endRaw.trim(), label);
    // Order only matters between two absolute dates; relative tokens depend on the property timezone.
    if (ISO_DATE.test(start) && ISO_DATE.test(end) && start > end) {
        throw new AxiError(`${label}: start date ${start} is after end date ${end}`, "VALIDATION_ERROR");
    }
    return { startDate: start, endDate: end, ...(name ? { name } : {}) };
}
function normalizeToken(token, label) {
    const lower = token.toLowerCase();
    const daysAgo = /^(\d+)daysago$/.exec(lower);
    if (daysAgo)
        return `${Number(daysAgo[1])}daysAgo`;
    if (RELATIVE_TOKENS.has(lower))
        return lower;
    if (ISO_DATE.test(token))
        return token;
    throw new AxiError(`${label}: unrecognized date token ${token}`, "VALIDATION_ERROR", [
        "Use YYYY-MM-DD, today, yesterday or NdaysAgo on either side of ..",
    ]);
}
/** The preceding period of equal length, as concrete dates. */
function previousPeriod(range, today) {
    const start = parseIso(resolveDateToken(range.startDate, today, "start"));
    const end = parseIso(resolveDateToken(range.endDate, today, "end"));
    const length = daysBetween(start, end) + 1;
    const prevEnd = addDays(start, -1);
    const prevStart = addDays(prevEnd, -(length - 1));
    return { startDate: isoDate(prevStart), endDate: isoDate(prevEnd) };
}
export function parseDateRanges(specs, opts = {}) {
    if (specs.length === 0)
        specs = ["7d"];
    if (specs.length > 4) {
        throw new AxiError(`at most 4 date ranges are allowed, got ${specs.length}`, "VALIDATION_ERROR");
    }
    const parsed = specs.map((spec, index) => parseSpec(spec, index));
    const names = new Set(parsed.map((range) => range.name).filter(Boolean));
    if (names.size !== parsed.filter((range) => range.name).length) {
        throw new AxiError("date range names must be unique", "VALIDATION_ERROR");
    }
    if (!opts.compare)
        return parsed;
    const today = opts.today ?? new Date();
    const multi = parsed.length > 1;
    const out = [];
    parsed.forEach((range, index) => {
        const base = range.name ?? (multi ? `r${index}` : "current");
        out.push({ ...range, name: base });
        out.push({ ...previousPeriod(range, today), name: base === "current" ? "previous" : `${base}_prev` });
    });
    if (out.length > 4) {
        throw new AxiError(`--compare doubles the date ranges; at most 2 are allowed with it, got ${parsed.length}`, "VALIDATION_ERROR");
    }
    return out;
}
