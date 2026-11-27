export const DAY = 86_400_000;
const OFFSET = 60 * 60 * 1000; // Lagos is UTC+1 all year (no daylight saving)

export const startOfDay = (d: Date) => new Date(Math.floor((d.getTime() + OFFSET) / DAY) * DAY - OFFSET);
export const dayKey = (d: Date) => new Date(d.getTime() + OFFSET).toISOString().slice(0, 10);
export const round2 = (n: number) => Math.round(n * 100) / 100;
