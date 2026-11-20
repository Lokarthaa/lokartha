export const WINDOW_DAYS = 91;
export const WINDOW_WEEKS = 13;

const MS_PER_DAY = 86_400_000;

/** Days since 1970-01-01 (UTC) of a `YYYY-MM-DD` date. */
export function dayNumber(date: string): number {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const d = Number(date.slice(8, 10));
  return Math.floor(Date.UTC(y, m - 1, d) / MS_PER_DAY);
}

export function addDays(date: string, days: number): string {
  return new Date((dayNumber(date) + days) * MS_PER_DAY)
    .toISOString()
    .slice(0, 10);
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  return dayNumber(to) - dayNumber(from);
}

/** 91 days ending the day before the application date. */
export function windowOf(applicationDate: string): {
  start: string;
  end: string;
} {
  const end = addDays(applicationDate, -1);
  return { start: addDays(end, -(WINDOW_DAYS - 1)), end };
}
