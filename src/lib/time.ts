import type { CalendarDay } from "../alpaca/types";

const ET = "America/New_York";

const dateFmt = new Intl.DateTimeFormat("en-CA", { timeZone: ET, year: "numeric", month: "2-digit", day: "2-digit" });
const partsFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: ET, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

/** Calendar date in New York, as YYYY-MM-DD. */
export function etDate(d: Date): string {
  return dateFmt.format(d);
}

/** Milliseconds New York is ahead of UTC at the given instant (negative). */
function etOffsetMs(at: Date): number {
  const p: Record<string, number> = {};
  for (const part of partsFmt.formatToParts(at)) if (part.type !== "literal") p[part.type] = Number(part.value);
  const asUtc = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** The UTC instant of a New York wall-clock time, e.g. ("2026-12-08", "09:30"). */
export function etWallTimeToUtc(date: string, hhmm: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = hhmm.split(":").map(Number);
  const wall = Date.UTC(y!, m! - 1, d!, hh!, mm!);
  // Two passes settle the offset when the first guess lands on the other side of a DST change.
  let utc = wall - etOffsetMs(new Date(wall));
  utc = wall - etOffsetMs(new Date(utc));
  return new Date(utc);
}

/** Sessions that opened after `fromIso` and at or before `toIso`. */
export function tradingDaysBetween(calendar: CalendarDay[], fromIso: string, toIso: string): number {
  const from = new Date(fromIso).getTime();
  const to = new Date(toIso).getTime();
  return calendar.filter((day) => {
    const open = new Date(day.open).getTime();
    return open > from && open <= to;
  }).length;
}

const clockFmt = new Intl.DateTimeFormat("en-US", { timeZone: ET, hourCycle: "h23", weekday: "short", hour: "2-digit", minute: "2-digit" });

/** True from 09:30 up to (not including) 16:00 New York time on a weekday. Holidays are not known here. */
export function isRegularHours(d: Date): boolean {
  const p: Record<string, string> = {};
  for (const part of clockFmt.formatToParts(d)) p[part.type] = part.value;
  if (p.weekday === "Sat" || p.weekday === "Sun") return false;
  const minutes = Number(p.hour) * 60 + Number(p.minute);
  return minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}
