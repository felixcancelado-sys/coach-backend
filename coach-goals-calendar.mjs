// Derived from My Book src/weekly-goals.ts. Regenerate when calendar rules change.
const DAY = 86400000;
const date = (year, month, day) => Date.UTC(year, month - 1, day);
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const monday = (ms) => ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY;
const nextMonday = (ms) => monday(ms + 6 * DAY);
function easter(year) {
    const a = year % 19, b = Math.floor(year / 100), c = year % 100;
    const d = Math.floor(b / 4), e = b % 4;
    const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4), k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const n = h + l - 7 * m + 114;
    return date(year, Math.floor(n / 31), n % 31 + 1);
}
// Optional per-year replacement of recess Mondays. No external calendar lookup.
const recessOverrides = {};
export function annualBookPlan(year, startMonth = 2) {
    if (!Number.isInteger(year) || year < 2027 || year > 2099)
        throw new Error("Unsupported academic year");
    if (startMonth !== 2 && startMonth !== 3) throw new Error("Invalid institutional start month");
  const june = nextMonday(date(year, 6, 1)) + 14 * DAY;
    const october = nextMonday(date(year, 10, 1)) + 7 * DAY;
    const defaultRecesses = [easter(year) - 6 * DAY, june, june + 7 * DAY, october].map(iso);
    const recesses = new Set(recessOverrides[year] ?? defaultRecesses);
    const periods = [
        { code: "PV1", start: nextMonday(date(year, startMonth, 1)), count: startMonth === 3 ? 6 : 7, units: [1, 2] },
        { code: "PV2", start: monday(date(year, 4, 1)), count: 8, units: [3, 4, 5] },
        { code: "PV3", start: monday(date(year, 6, 1)), count: startMonth === 3 ? 8 : 10, units: [6, 7, 8] },
        { code: "PV4", start: monday(date(year, 9, 1)), count: startMonth === 3 ? 6 : 7, units: [9, 10] },
    ];
    const result = [];
    let nextFree = periods[0].start;
    for (const p of periods) {
        const starts = [];
        for (let day = Math.max(p.start, nextFree); starts.length < p.count; day += 7 * DAY) {
            if (!recesses.has(iso(day)))
                starts.push(day);
            nextFree = day + 7 * DAY;
        }
        const slots = p.units.flatMap(unitOrder => Array.from({ length: 8 }, (_, i) => ({ unitOrder, activityOrder: i + 1 })));
        const count = starts.length;
        if (!count || Math.ceil(slots.length / count) > 3 || Math.floor(slots.length / count) < 2) {
            throw new Error(`Review calendar ${year} ${p.code}`);
        }
        const base = Math.floor(slots.length / count);
        const extra = slots.length % count;
        let offset = 0;
        starts.forEach((day, i) => {
            const amount = base + (i < extra ? 1 : 0);
            result.push({ period: p.code, week: i + 1, start: iso(day), endExclusive: iso(day + 7 * DAY), slots: slots.slice(offset, offset + amount) });
            offset += amount;
        });
    }
    return result;
}
export const weekBoundary = (day) => new Date(`${day}T00:00:00-05:00`);
export function currentBookWeek(plan, now) {
    return plan.find(w => now >= weekBoundary(w.start) && now < weekBoundary(w.endExclusive)) ?? null;
}
export function resolveGoalSlots(week, units) {
    return week.slots.map(slot => {
        const matchingUnits = units.filter(u => u.sortOrder === slot.unitOrder);
        const matches = matchingUnits.length === 1 ? matchingUnits[0].activities.filter(a => a.sortOrder === slot.activityOrder) : [];
        const activity = matches.length === 1 ? matches[0] : null;
        return { ...slot, activityId: activity?.id ?? null, title: activity?.title ?? null };
    });
}
export function calculateBookGoal(slots, completedIds) {
    const ids = new Set(completedIds);
    const activities = slots.map(s => ({ ...s, completed: s.activityId !== null && ids.has(s.activityId) }));
    const planned = activities.length;
    const available = activities.filter(s => s.activityId !== null).length;
    const completed = activities.filter(s => s.completed).length;
    const measurable = planned > 0 && available === planned;
    return {
        status: !measurable ? "CONTENT_PENDING" : completed === planned ? "MET" : "IN_PROGRESS",
        planned, available, completed,
        pending: measurable ? planned - completed : null,
        percent: measurable ? Math.round(100 * completed / planned) : null,
        activities,
    };
}
