/** Dates are rendered on the server, so pin the time zone (Brayden is in Sydney). Override with APP_TIMEZONE. */
const TZ = process.env.APP_TIMEZONE ?? "Australia/Sydney";

export function formatDateTime(iso: string | Date): string {
  return new Date(iso).toLocaleString("en-AU", { timeZone: TZ, dateStyle: "medium", timeStyle: "short" });
}

export function formatDate(iso: string | Date): string {
  return new Date(iso).toLocaleDateString("en-AU", { timeZone: TZ, dateStyle: "medium" });
}

export function formatTime(iso: string | Date): string {
  return new Date(iso).toLocaleTimeString("en-AU", { timeZone: TZ, timeStyle: "short" });
}

/** How far the app's time zone is ahead of UTC at a moment, in milliseconds. */
function offsetAt(at: Date): number {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - Math.floor(at.getTime() / 1000) * 1000;
}

/** The moment a day (YYYY-MM-DD) begins in the app's time zone, for comparing with stored times. */
export function startOfDay(day: string): Date {
  const utc = Date.parse(`${day}T00:00:00Z`);
  // Twice: the first guess can land on the other side of a daylight-saving change.
  const guess = utc - offsetAt(new Date(utc));
  return new Date(utc - offsetAt(new Date(guess)));
}
