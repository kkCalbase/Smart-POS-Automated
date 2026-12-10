/** Dates as the shop sees them: YYYY-MM-DD in Nairobi time. */
export const nairobiDay = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi" }).format(d);

/** "2026-12-08" plus or minus whole days. */
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

export function firstOfMonth(day: string, monthsBack = 0): string {
  const d = new Date(`${day}T00:00:00Z`);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - monthsBack, 1)).toISOString().slice(0, 10);
}

/** "Tue 8 Dec" */
export function shortDay(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString("en-KE", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}