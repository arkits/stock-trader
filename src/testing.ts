import type { Bar, CalendarDay } from "./alpaca/types";
import { type MarketContext, NO_MARKET as SIGNALS_NO_MARKET, type SignalSnapshot, computeSnapshot } from "./pipeline/signals";
import type { ThesisFields } from "./thesis/types";
import type { Portfolio } from "./decider/types";
import type { SectorRow, SectorSource } from "./sectors";
import type { Db } from "./db";
import { events } from "./db/schema";
import { type Config, loadConfig } from "./config";

/**
 * A valid Config for tests. Pass env overrides as strings, exactly as the process would see them.
 * Ticks have no offset here, so tests can use round slot times (14:45, 15:00, ...); schedule.test.ts covers the offset.
 */
export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({ APCA_API_KEY_ID: "k", APCA_API_SECRET_KEY: "s", CLAUDE_CODE_OAUTH_TOKEN: "t", TICK_OFFSET_MINUTES: "0", ...env });
}

/** Resolves once pending promise callbacks have run. */
export const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Every event written so far, in insertion order. */
export const eventsOf = (db: Db) => db.select().from(events).orderBy(events.id).all();

/** `count` completed daily bars ending 2026-12-07 (the day before the test session), oldest first. */
export function dailyHistory(count: number, close = 100, volume = 1_000_000): Bar[] {
  const end = new Date("2026-12-07T05:00:00.000Z").getTime();
  return Array.from({ length: count }, (_, i) => ({
    t: new Date(end - (count - 1 - i) * 86_400_000).toISOString(),
    o: close, h: close + 1, l: close - 1, c: close, v: volume,
  }));
}

export const TEST_SESSION: CalendarDay = { date: "2026-12-08", open: "2026-12-08T14:30:00.000Z", close: "2026-12-08T21:00:00.000Z" };
export const NO_MARKET: MarketContext = SIGNALS_NO_MARKET;

/** A snapshot with the given last price and optional price-field overrides; everything else is null. */
export function testSnapshot(symbol: string, last: number | null = 100, price: Partial<SignalSnapshot["price"]> = {}): SignalSnapshot {
  const snap = computeSnapshot({
    symbol, daily: [], intraday: [], last, quote: null, now: new Date("2026-12-08T15:00:00.000Z"), session: TEST_SESSION,
    priceAtLastReview: null, priceAtCatalyst: null, market: NO_MARKET,
  });
  return { ...snap, price: { ...snap.price, ...price } };
}

export const TEST_FIELDS: ThesisFields = {
  catalyst: "Raised guidance", newsIds: [], rationale: "Estimates move up", horizon: "days", reviewBy: "2026-12-15",
  entryMaxPrice: 101, targetPrice: 112, stopPrice: 96, invalidation: ["Guidance walked back"], confidence: 0.7,
};

/** A portfolio block for decider tests: an empty account with the default limits. */
export const TEST_PORTFOLIO: Portfolio = {
  equity: 100_000, cash: 100_000, investedPct: 0, targetInvestedPct: 60, regime: "risk_on", openPositions: 0, maxOpenPositions: 8,
  maxPositionPct: 5, minStopPct: 1, maxStopPct: 10, maxAdds: 1, minConfidence: 0.6, minRewardRisk: 1.5, swapsLeftToday: 1, swapMinConfidenceGain: 0.1,
};

/**
 * A sector source for tests: the given sectors plus enough filler symbols to pass the minimum-row check.
 * Never touches the network. `fail` makes the next fetches throw.
 */
export function fakeSectors(sectors: Record<string, string> = {}): SectorSource & { fail: boolean; calls: number } {
  const source = {
    fail: false,
    calls: 0,
    async fetchAll(): Promise<SectorRow[]> {
      source.calls++;
      if (source.fail) throw new Error("nasdaq down");
      const filler = Array.from({ length: 3_000 }, (_, i) => ({ symbol: `FILL${i}`, sector: "Miscellaneous", industry: "Filler" }));
      return [...Object.entries(sectors).map(([symbol, sector]) => ({ symbol, sector, industry: `${sector} industry` })), ...filler];
    },
  };
  return source;
}
