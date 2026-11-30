const UNIT_MINUTES = { d: 1440, h: 60, m: 1 };
/** Added to the declared away time, so returning a little late still finds the cache warm. */
export const DEFAULT_GRACE = "30m";
/** Parses durations such as `2h`, `90m`, `1h30m` or `1d` into whole minutes. */
export function parseDurationMinutes(text) {
    const input = text.trim().toLowerCase();
    const pattern = /(\d+(?:\.\d+)?)\s*([dhm])/g;
    let total = 0;
    let consumed = 0;
    for (const match of input.matchAll(pattern)) {
        if (match.index !== consumed)
            break;
        total += Number(match[1]) * UNIT_MINUTES[match[2]];
        consumed = match.index + match[0].length;
    }
    if (consumed === 0 || consumed !== input.length) {
        throw new Error(`Cannot parse the duration "${text}"; write it like 2h, 90m or 1h30m`);
    }
    const minutes = Math.round(total);
    if (minutes <= 0)
        throw new Error(`The duration must be greater than 0: "${text}"`);
    return minutes;
}
export function formatMinutes(minutes) {
    // Short spans such as the 4m15s refresh interval of a 5-minute TTL keep their seconds.
    if (minutes < 10 && !Number.isInteger(minutes)) {
        const seconds = Math.round(minutes * 60);
        const m = Math.floor(seconds / 60);
        const s = seconds % 60;
        if (m === 0)
            return `${s} s`;
        return s === 0 ? `${m} min` : `${m} min ${s} s`;
    }
    const whole = Math.round(minutes);
    const h = Math.floor(whole / 60);
    const m = whole % 60;
    if (h === 0)
        return `${m} min`;
    if (m === 0)
        return `${h} h`;
    return `${h} h ${m} min`;
}
