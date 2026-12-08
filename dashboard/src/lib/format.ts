const MINUS = "−";

/** Signed percent: +1.25%, −0.40%, 0.00%. A dash when there is no value. */
export function pct(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "–";
  const sign = n > 0 ? "+" : n < 0 ? MINUS : "";
  return `${sign}${Math.abs(n).toFixed(digits)}%`;
}

export const usd = (n: number | null | undefined): string =>
  n === null || n === undefined ? "–" : n.toLocaleString("en-US", { style: "currency", currency: "USD" });

export const price = (n: number | null | undefined): string => (n === null || n === undefined ? "–" : n.toFixed(2));

const DATE_TIME = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const DAY = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

export const dateTime = (iso: string | null | undefined): string => (iso ? DATE_TIME.format(new Date(iso)) : "–");
export const clock = (iso: string): string => TIME.format(new Date(iso));
export const day = (iso: string): string => DAY.format(new Date(iso));

/** "3m ago", "in 12m", "2d ago". */
export function relative(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "–";
  const diff = new Date(iso).getTime() - now;
  const abs = Math.abs(diff);
  const text = abs < 60_000 ? "under 1m" : abs < 3_600_000 ? `${Math.round(abs / 60_000)}m` : abs < 86_400_000 ? `${Math.round(abs / 3_600_000)}h` : `${Math.round(abs / 86_400_000)}d`;
  return diff > 0 ? `in ${text}` : `${text} ago`;
}

export function duration(startIso: string | null, endIso: string | null): string {
  if (!startIso || !endIso) return "–";
  const s = Math.max(0, Math.round((new Date(endIso).getTime() - new Date(startIso).getTime()) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export const count = (n: number): string => n.toLocaleString("en-US");

/** Return of a closed trade in percent, or null when it never traded or the exit is unknown. */
export const tradeReturn = (entry: number | null, exit: number | null): number | null =>
  entry && exit ? (exit / entry - 1) * 100 : null;

/** Share counts: whole numbers as they are, fractions to four places. */
export const shares = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/0+$/, ""));
