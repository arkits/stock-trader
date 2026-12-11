import { floorPrice } from "../lib/price";
import type { SignalSnapshot } from "../pipeline/signals";
import type { RiskSettings } from "../risk/settings";
import type { Thesis } from "./types";

export type TrailDecision = { stopPrice: number; rule: "chandelier" | "breakeven"; detail: string };

/**
 * Where code would raise a held position's stop, or null to leave it. Two rules, the higher wins:
 * - chandelier exit: the highest close since entry minus `trailAtrMultiple` ATRs, so a winner gives back at most a few
 *   days of normal noise from its best close;
 * - breakeven: once the price is `breakevenAtR` times the initial risk above the entry, the stop moves to the entry,
 *   so a trade that worked cannot turn into a loss.
 * The stop never moves down, and never closer than `minStopPct` under the current price (the broker refuses a stop at
 * or above the market, and one that tight would be hit by ordinary noise).
 */
export function trailingStop(thesis: Thesis, snap: SignalSnapshot | undefined, s: RiskSettings): TrailDecision | null {
  if (thesis.status !== "active" || !snap) return null;
  const last = snap.price.last;
  if (last === null || !(last > 0)) return null;
  const current = thesis.current.stopPrice;

  const candidates: TrailDecision[] = [];
  const atrPct = snap.trend.atrPct;
  const high = snap.price.highSinceEntry;
  if (atrPct !== null && atrPct > 0 && high !== null) {
    const atr = (atrPct / 100) * last;
    const level = high - s.trailAtrMultiple * atr;
    candidates.push({ stopPrice: level, rule: "chandelier", detail: `highest close ${high.toFixed(2)} minus ${s.trailAtrMultiple} ATR (${atr.toFixed(2)})` });
  }
  const entry = thesis.entryPrice;
  const entryStop = thesis.entryStopPrice;
  if (entry !== null && entryStop !== null && entry > entryStop) {
    const risk = entry - entryStop;
    if (last >= entry + s.breakevenAtR * risk) {
      candidates.push({ stopPrice: entry, rule: "breakeven", detail: `price ${last} is ${((last - entry) / risk).toFixed(1)}R above the entry ${entry}` });
    }
  }
  if (candidates.length === 0) return null;

  const best = candidates.reduce((a, b) => (b.stopPrice > a.stopPrice ? b : a));
  const ceiling = last * (1 - s.minStopPct);
  const stopPrice = floorPrice(Math.min(best.stopPrice, ceiling));
  // Only a real raise: a cent or more, so rounding never churns the broker order.
  if (stopPrice < current + 0.01) return null;
  return { ...best, stopPrice };
}
