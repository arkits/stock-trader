import type { PriceEvidence } from "../alpaca/types";

/** A bid/ask gap wider than this says little about where the stock trades. IEX's own book is often several percent wide. */
const MAX_SPREAD_PCT = 0.003;

/** `stale` means a newer print or quote may still arrive, so it is worth asking again. */
export type LivePrice = { price: number; stale?: undefined } | { price: null; stale: string };

/**
 * The price a stock can be bought at now, or why that is not known.
 *
 * The plan only serves live data from IEX, one exchange with a small share of the trading, so its last trade can be
 * minutes old while the stock moves elsewhere. Its quotes update far more often. So: the last trade counts only while
 * it is recent, a recent narrow quote counts as much as a trade, and the lowest of them wins, because a missed fall is
 * what this guards against. A recent ask below the rest counts however wide the quote is: someone is selling there.
 */
export function livePrice({ trade, quote }: PriceEvidence, now: Date, maxAgeSeconds: number): LivePrice {
  const age = (at: string) => (now.getTime() - new Date(at).getTime()) / 1000;
  const recent = (at: string) => age(at) <= maxAgeSeconds;

  const seen: number[] = [];
  if (trade && trade.price > 0 && recent(trade.at)) seen.push(trade.price);
  // One-sided quotes come with a 0 for the missing side.
  const q = quote && recent(quote.at) ? quote : null;
  if (q && q.bid > 0 && q.ask >= q.bid) {
    const mid = (q.bid + q.ask) / 2;
    if ((q.ask - q.bid) / mid <= MAX_SPREAD_PCT) seen.push(mid);
  }
  if (seen.length === 0) {
    const last = trade ? `the last trade on IEX is ${Math.round(age(trade.at))}s old` : "IEX has no trade";
    return { price: null, stale: `${last} and there is no recent narrow quote, the limit is ${maxAgeSeconds}s` };
  }
  if (q && q.ask > 0) seen.push(q.ask);
  return { price: Math.min(...seen) };
}
