import type { Bar, CalendarDay, MarketDataClient, Quote } from "../alpaca/types";
import { etDate, isRegularHours } from "../lib/time";
import type { Now } from "../log/events";
import { atr, pct, rsi, sma } from "./indicators";

export type MarketContext = {
  spyPrice: number | null;
  spyDayPct: number | null;
  qqqDayPct: number | null;
  iwmDayPct: number | null;
  spyVsSma50Pct: number | null;
};

/** Everything code knows about one symbol at one moment. All percentages are in percent units (2.5 = +2.5%). */
export type SignalSnapshot = {
  symbol: string;
  asOf: string;
  price: {
    last: number | null;
    dayPct: number | null;
    /** The last completed session's close against the one before it. Before the open this is "yesterday's move". */
    prevDayPct: number | null;
    gapPct: number | null;
    sinceReviewPct: number | null;
    sinceCatalystPct: number | null;
  };
  volume: { today: number | null; avg20d: number | null; relative: number | null; avgDollarVolume20d: number | null };
  trend: {
    vsSma20Pct: number | null;
    vsSma50Pct: number | null;
    ret5dPct: number | null;
    ret20dPct: number | null;
    rsi14: number | null;
    atrPct: number | null;
    vs52wHighPct: number | null;
  };
  intraday: Bar[];
  relToSpyDayPct: number | null;
  spreadPct: number | null;
};

export const INDEX_SYMBOLS = ["SPY", "QQQ", "IWM"] as const;
const DAILY_BARS = 260;
const LIGHT_DAILY_BARS = 22;
const INTRADAY_BARS = 8;
/** Asked for so that eight regular-hours bars survive after pre-market and after-hours prints are dropped. */
const INTRADAY_FETCH = 48;
const NO_MARKET: MarketContext = { spyPrice: null, spyDayPct: null, qqqDayPct: null, iwmDayPct: null, spyVsSma50Pct: null };

const mean = (values: number[]): number => values.reduce((a, b) => a + b, 0) / values.length;

export function computeSnapshot(input: {
  symbol: string;
  daily: Bar[];
  intraday: Bar[];
  last: number | null;
  quote: Quote | null;
  now: Date;
  session: CalendarDay | null;
  priceAtLastReview: number | null;
  priceAtCatalyst: number | null;
  market: MarketContext;
}): SignalSnapshot {
  const { daily, now, session } = input;
  const nowMs = now.getTime();

  // The newest daily bar is today's unfinished bar once the session has printed; everything before it is complete.
  const newest = daily.at(-1);
  const today = newest && etDate(new Date(newest.t)) === etDate(now) ? newest : null;
  const completed = today ? daily.slice(0, -1) : daily;
  const closes = completed.map((b) => b.c);
  const prevClose = closes.at(-1) ?? null;
  const last = input.last ?? today?.c ?? prevClose;

  const last20 = completed.slice(-20);
  const has20 = last20.length === 20;
  const avg20d = has20 ? mean(last20.map((b) => b.v)) : null;
  const avgDollarVolume20d = has20 ? mean(last20.map((b) => b.c * b.v)) : null;

  const open = session ? new Date(session.open).getTime() : null;
  const close = session ? new Date(session.close).getTime() : null;
  const inSession = open !== null && close !== null && nowMs >= open && nowMs < close;
  let relative: number | null = null;
  if (today && avg20d && open !== null && close !== null) {
    const elapsed = Math.min(1, Math.max(0.05, (nowMs - open) / (close - open)));
    relative = today.v / (avg20d * elapsed);
  }

  const dayPct = pct(prevClose, last);
  const atrValue = atr(completed);
  const high52w = daily.length ? Math.max(...daily.map((b) => b.h)) : null;
  const closeBack = (sessions: number): number | null => closes.at(-sessions) ?? null;

  let spreadPct: number | null = null;
  if (inSession && input.quote && input.quote.bid > 0 && input.quote.ask >= input.quote.bid) {
    const mid = (input.quote.bid + input.quote.ask) / 2;
    spreadPct = ((input.quote.ask - input.quote.bid) / mid) * 100;
  }

  return {
    symbol: input.symbol,
    asOf: now.toISOString(),
    price: {
      last,
      dayPct,
      prevDayPct: pct(closes.at(-2) ?? null, prevClose),
      gapPct: today ? pct(prevClose, today.o) : null,
      sinceReviewPct: pct(input.priceAtLastReview, last),
      sinceCatalystPct: pct(input.priceAtCatalyst, last),
    },
    volume: { today: today?.v ?? null, avg20d, relative, avgDollarVolume20d },
    trend: {
      vsSma20Pct: pct(sma(closes, 20), last),
      vsSma50Pct: pct(sma(closes, 50), last),
      ret5dPct: pct(closeBack(5), last),
      ret20dPct: pct(closeBack(20), last),
      rsi14: rsi(today && last !== null ? [...closes, last] : closes),
      atrPct: atrValue !== null && last ? (atrValue / last) * 100 : null,
      vs52wHighPct: pct(high52w, last),
    },
    intraday: input.intraday,
    relToSpyDayPct: dayPct !== null && input.market.spyDayPct !== null ? dayPct - input.market.spyDayPct : null,
    spreadPct,
  };
}

/**
 * Fetches market data once for all symbols and computes a snapshot for each, plus SPY, QQQ and IWM.
 * A symbol with no data still gets a snapshot (all nulls), so callers never have to check for a missing key.
 */
export async function buildSnapshots(
  deps: { marketData: MarketDataClient; now: Now },
  symbols: string[],
  refs: Record<string, { priceAtLastReview: number | null; priceAtCatalyst: number | null }>,
  session: CalendarDay | null,
  opts: { light?: boolean } = {}
): Promise<{ snapshots: Record<string, SignalSnapshot>; market: MarketContext }> {
  const all = [...new Set([...symbols, ...INDEX_SYMBOLS])];
  // The light form is for screening hundreds of symbols: enough for price, day change and the 20-day averages, nothing more.
  const [daily, intraday, trades, quotes] = await Promise.all([
    deps.marketData.getDailyBars(all, opts.light ? LIGHT_DAILY_BARS : DAILY_BARS),
    opts.light ? {} : deps.marketData.getIntradayBars(all, INTRADAY_FETCH),
    deps.marketData.getLatestTrades(all),
    opts.light ? {} : deps.marketData.getLatestQuotes(all),
  ]);
  const now = deps.now();

  const snapshot = (symbol: string, market: MarketContext): SignalSnapshot =>
    computeSnapshot({
      symbol,
      daily: daily[symbol] ?? [],
      intraday: ((intraday as Record<string, Bar[]>)[symbol] ?? []).filter((b) => isRegularHours(new Date(b.t))).slice(-INTRADAY_BARS),
      last: trades[symbol] ?? null,
      quote: (quotes as Record<string, Quote>)[symbol] ?? null,
      now,
      session,
      priceAtLastReview: refs[symbol]?.priceAtLastReview ?? null,
      priceAtCatalyst: refs[symbol]?.priceAtCatalyst ?? null,
      market,
    });

  const spy = snapshot("SPY", NO_MARKET);
  const market: MarketContext = {
    spyPrice: spy.price.last,
    spyDayPct: spy.price.dayPct,
    qqqDayPct: snapshot("QQQ", NO_MARKET).price.dayPct,
    iwmDayPct: snapshot("IWM", NO_MARKET).price.dayPct,
    spyVsSma50Pct: spy.trend.vsSma50Pct,
  };

  const snapshots: Record<string, SignalSnapshot> = {};
  for (const symbol of all) snapshots[symbol] = snapshot(symbol, market);
  return { snapshots, market };
}
