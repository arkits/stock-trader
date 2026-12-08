import type { Bar } from "../alpaca/types";

/** Mean of the last `n` values, or null when there are fewer than `n`. */
export function sma(values: number[], n: number): number | null {
  if (n <= 0 || values.length < n) return null;
  let sum = 0;
  for (let i = values.length - n; i < values.length; i++) sum += values[i]!;
  return sum / n;
}

/** Wilder's RSI. Needs n + 1 closes. A series with no movement at all reads 50. */
export function rsi(closes: number[], n = 14): number | null {
  if (closes.length < n + 1) return null;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= n; i++) {
    const change = closes[i]! - closes[i - 1]!;
    if (change > 0) avgGain += change;
    else avgLoss -= change;
  }
  avgGain /= n;
  avgLoss /= n;
  for (let i = n + 1; i < closes.length; i++) {
    const change = closes[i]! - closes[i - 1]!;
    avgGain = (avgGain * (n - 1) + Math.max(change, 0)) / n;
    avgLoss = (avgLoss * (n - 1) + Math.max(-change, 0)) / n;
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

/** Wilder's average true range. Needs n + 1 bars. */
export function atr(bars: Bar[], n = 14): number | null {
  if (bars.length < n + 1) return null;
  const trueRange = (i: number): number => {
    const bar = bars[i]!;
    const prevClose = bars[i - 1]!.c;
    return Math.max(bar.h - bar.l, Math.abs(bar.h - prevClose), Math.abs(bar.l - prevClose));
  };
  let value = 0;
  for (let i = 1; i <= n; i++) value += trueRange(i);
  value /= n;
  for (let i = n + 1; i < bars.length; i++) value = (value * (n - 1) + trueRange(i)) / n;
  return value;
}

/** Percent change from `from` to `to`, e.g. 2.5 for +2.5%. Null when either side is missing or `from` is zero. */
export function pct(from: number | null | undefined, to: number | null | undefined): number | null {
  if (from == null || to == null || from === 0) return null;
  return (to / from - 1) * 100;
}
