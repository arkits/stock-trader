import { expect, test } from "bun:test";
import { createFakeAlpaca } from "../alpaca/fake";
import type { Bar } from "../alpaca/types";
import { type MarketContext, NO_MARKET, buildSnapshots, computeSnapshot, regimeOf } from "./signals";

const session = { date: "2026-12-08", open: "2026-12-08T14:30:00.000Z", close: "2026-12-08T21:00:00.000Z" };
const midSession = new Date("2026-12-08T17:45:00.000Z");
const noMarket: MarketContext = NO_MARKET;

/** `count` completed daily bars ending the day before the session, oldest first. */
function history(count: number, close = 100, volume = 1_000_000): Bar[] {
  const end = new Date("2026-12-07T05:00:00.000Z").getTime();
  return Array.from({ length: count }, (_, i) => ({
    t: new Date(end - (count - 1 - i) * 86_400_000).toISOString(),
    o: close, h: close + 1, l: close - 1, c: close, v: volume,
  }));
}
const todayBar = (over: Partial<Bar> = {}): Bar => ({ t: "2026-12-08T05:00:00.000Z", o: 102, h: 106, l: 101, c: 104.5, v: 800_000, ...over });

const base = {
  symbol: "XYZ", intraday: [], last: 105, quote: null, now: midSession, session, priceAtLastReview: null, priceAtCatalyst: null,
  market: noMarket,
};

test("price fields", () => {
  const snap = computeSnapshot({ ...base, daily: [...history(30), todayBar()], priceAtLastReview: 104, priceAtCatalyst: 100 });
  expect(snap.symbol).toBe("XYZ");
  expect(snap.asOf).toBe("2026-12-08T17:45:00.000Z");
  expect(snap.price.last).toBe(105);
  expect(snap.price.gapPct).toBeCloseTo(2);
  expect(snap.price.dayPct).toBeCloseTo(5);
  expect(snap.price.sinceReviewPct).toBeCloseTo(0.9615, 3);
  expect(snap.price.sinceCatalystPct).toBeCloseTo(5);
});

test("without a latest trade the price falls back to the newest bar's close", () => {
  expect(computeSnapshot({ ...base, last: null, daily: [...history(30), todayBar()] }).price.last).toBe(104.5);
  expect(computeSnapshot({ ...base, last: null, daily: history(30) }).price.last).toBe(100);
});

test("before today's bar exists there is no gap and the day change is measured from the last close", () => {
  const snap = computeSnapshot({ ...base, daily: history(30), last: 101 });
  expect(snap.price.gapPct).toBeNull();
  expect(snap.price.dayPct).toBeCloseTo(1);
  expect(snap.volume.today).toBeNull();
  expect(snap.volume.relative).toBeNull();
});

test("relative volume halfway through the session", () => {
  const snap = computeSnapshot({ ...base, daily: [...history(25), todayBar({ v: 800_000 })] });
  expect(snap.volume.today).toBe(800_000);
  expect(snap.volume.avg20d).toBe(1_000_000);
  expect(snap.volume.relative).toBeCloseTo(1.6);
});

test("relative volume is null without a session and clamps elapsed time early in the day", () => {
  const daily = [...history(25), todayBar({ v: 100_000 })];
  expect(computeSnapshot({ ...base, daily, session: null }).volume.relative).toBeNull();
  const atOpen = computeSnapshot({ ...base, daily, now: new Date("2026-12-08T14:31:00.000Z") });
  expect(atOpen.volume.relative).toBeCloseTo(100_000 / (1_000_000 * 0.05));
  const afterClose = computeSnapshot({ ...base, daily, now: new Date("2026-12-08T21:10:00.000Z") });
  expect(afterClose.volume.relative).toBeCloseTo(0.1);
});

test("avgDollarVolume20d is the mean of close × volume over 20 completed sessions", () => {
  const old = history(5, 900, 9_000_000).map((b, i) => ({ ...b, t: new Date(Date.parse("2026-11-01T05:00:00Z") + i * 86_400_000).toISOString() }));
  const snap = computeSnapshot({ ...base, daily: [...old, ...history(20, 50, 1_000_000), todayBar({ c: 500, v: 99_000_000 })] });
  expect(snap.volume.avgDollarVolume20d).toBe(50_000_000);
  expect(computeSnapshot({ ...base, daily: history(19, 50, 1_000_000) }).volume.avgDollarVolume20d).toBeNull();
});

test("trend fields", () => {
  const daily = [...history(260, 100), todayBar({ h: 120 })];
  daily[100] = { ...daily[100]!, h: 150 };
  const snap = computeSnapshot({ ...base, daily, last: 105 });
  expect(snap.trend.vsSma20Pct).toBeCloseTo(5);
  expect(snap.trend.vsSma50Pct).toBeCloseTo(5);
  expect(snap.trend.ret5dPct).toBeCloseTo(5);
  expect(snap.trend.ret20dPct).toBeCloseTo(5);
  expect(snap.trend.rsi14).toBe(100);
  expect(snap.trend.atrPct).toBeCloseTo((2 / 105) * 100);
  expect(snap.trend.vs52wHighPct).toBeCloseTo(-30);
});

test("spreadPct from bid 99.9 / ask 100.1 is ≈ 0.2, and null outside the session", () => {
  const input = { ...base, daily: history(30), quote: { bid: 99.9, ask: 100.1 } };
  expect(computeSnapshot(input).spreadPct).toBeCloseTo(0.2, 3);
  expect(computeSnapshot({ ...input, now: new Date("2026-12-08T22:00:00.000Z") }).spreadPct).toBeNull();
  expect(computeSnapshot({ ...input, quote: { bid: 0, ask: 100 } }).spreadPct).toBeNull();
});

test("relToSpyDayPct is dayPct minus market.spyDayPct", () => {
  const snap = computeSnapshot({ ...base, daily: [...history(30), todayBar()], market: { ...noMarket, spyDayPct: 1.5 } });
  expect(snap.relToSpyDayPct).toBeCloseTo(3.5);
});

test("a symbol with no bars yields all-null numeric fields and no throw", () => {
  const snap = computeSnapshot({ ...base, daily: [], last: null });
  expect(snap.price).toEqual({ last: null, prevClose: null, dayPct: null, prevDayPct: null, gapPct: null, sinceReviewPct: null, sinceCatalystPct: null, highSinceEntry: null });
  expect(snap.volume).toEqual({ today: null, avg20d: null, relative: null, avgDollarVolume20d: null });
  expect(snap.trend).toEqual({
    vsSma20Pct: null, vsSma50Pct: null, vsSma200Pct: null, ret5dPct: null, ret20dPct: null, rsi14: null, atrPct: null, vs52wHighPct: null,
    rsVsSpy20dPct: null,
  });
  expect(snap.openingRange).toBeNull();
  expect(snap.vsOpeningRangeHighPct).toBeNull();
  expect(snap.intraday).toEqual([]);
  expect(snap.relToSpyDayPct).toBeNull();
  expect(snap.spreadPct).toBeNull();
});

test("buildSnapshots adds SPY, QQQ, IWM and fills market context", async () => {
  const fake = createFakeAlpaca({
    dailyBars: { XYZ: [...history(60), todayBar()], SPY: history(60, 600), QQQ: history(60, 500), IWM: history(60, 200) },
    trades: { XYZ: 105, SPY: 606, QQQ: 495, IWM: 200 },
    quotes: { XYZ: { bid: 104.9, ask: 105.1 } },
  });
  const requested: string[][] = [];
  const marketData = {
    ...fake.marketData,
    getDailyBars: (symbols: string[], days: number) => (requested.push(symbols), fake.marketData.getDailyBars(symbols, days)),
  };
  const { snapshots, market } = await buildSnapshots(
    { marketData, now: () => midSession },
    ["XYZ", "NOPE"],
    { XYZ: { priceAtLastReview: 100, priceAtCatalyst: null } },
    session
  );
  expect(requested[0]!.sort()).toEqual(["IWM", "NOPE", "QQQ", "SPY", "XYZ"]);
  expect(market.spyPrice).toBe(606);
  expect(market.spyDayPct).toBeCloseTo(1);
  expect(market.qqqDayPct).toBeCloseTo(-1);
  expect(market.iwmDayPct).toBeCloseTo(0);
  expect(market.spyVsSma50Pct).toBeCloseTo(1);
  expect(snapshots.XYZ!.price.sinceReviewPct).toBeCloseTo(5);
  expect(snapshots.XYZ!.relToSpyDayPct).toBeCloseTo(4);
  expect(snapshots.XYZ!.spreadPct).toBeCloseTo(0.19, 1);
  expect(snapshots.NOPE!.price.last).toBeNull();
  expect(Object.keys(snapshots).sort()).toEqual(["IWM", "NOPE", "QQQ", "SPY", "XYZ"]);
});

test("buildSnapshots keeps only the last eight regular-hours 15-minute bars", async () => {
  const bar = (t: string, c: number): Bar => ({ t, o: c, h: c, l: c, c, v: 10 });
  const fake = createFakeAlpaca({
    dailyBars: { XYZ: history(30) },
    intradayBars: {
      XYZ: [
        bar("2026-12-07T20:45:00Z", 1), // yesterday's last regular bar
        bar("2026-12-07T21:00:00Z", 2), // after hours
        bar("2026-12-08T13:00:00Z", 3), // pre-market
        ...Array.from({ length: 9 }, (_, i) => bar(new Date(Date.parse("2026-12-08T14:30:00Z") + i * 900_000).toISOString(), 10 + i)),
      ],
    },
  });
  const { snapshots } = await buildSnapshots({ marketData: fake.marketData, now: () => midSession }, ["XYZ"], {}, session);
  expect(snapshots.XYZ!.intraday.map((b) => b.c)).toEqual([11, 12, 13, 14, 15, 16, 17, 18]);
});

test("prevClose is the last completed session's close, not today's unfinished bar", () => {
  const daily = history(30);
  daily[29] = { ...daily[29]!, c: 94 };
  expect(computeSnapshot({ ...base, daily }).price.prevClose).toBe(94);
  expect(computeSnapshot({ ...base, daily: [...daily, todayBar()] }).price.prevClose).toBe(94);
});

test("prevDayPct is the last completed session's close against the one before", () => {
  const daily = history(30);
  daily[29] = { ...daily[29]!, c: 94 };
  expect(computeSnapshot({ ...base, daily }).price.prevDayPct).toBeCloseTo(-6);
  expect(computeSnapshot({ ...base, daily: [...daily, todayBar()] }).price.prevDayPct).toBeCloseTo(-6);
  expect(computeSnapshot({ ...base, daily: history(1) }).price.prevDayPct).toBeNull();
});

test("regimeOf: below the 200-day is risk_off, below only the 50-day is caution, unknown is risk_on", () => {
  expect(regimeOf(-1, -0.5)).toBe("risk_off");
  expect(regimeOf(2, -0.1)).toBe("risk_off");
  expect(regimeOf(-1, 3)).toBe("caution");
  expect(regimeOf(1, 3)).toBe("risk_on");
  expect(regimeOf(null, null)).toBe("risk_on");
});

test("rsVsSpy20dPct is the 20-day return minus SPY's", () => {
  // history(30) is flat at 100, so the 20-day return is the move to the last price: +5%.
  const snap = computeSnapshot({ ...base, daily: [...history(30), todayBar()], market: { ...noMarket, spyRet20dPct: 2 } });
  expect(snap.trend.ret20dPct).toBeCloseTo(5);
  expect(snap.trend.rsVsSpy20dPct).toBeCloseTo(3);
});

test("highSinceEntry uses closes after the entry day and the current price", () => {
  const bars = history(10);
  bars[7] = { ...bars[7]!, c: 130, h: 140 }; // the entry day: its high must not count
  bars[8] = { ...bars[8]!, c: 120, h: 125 };
  const snap = computeSnapshot({ ...base, daily: bars, enteredAt: bars[7]!.t });
  expect(snap.price.highSinceEntry).toBe(120);
  expect(computeSnapshot({ ...base, daily: bars, enteredAt: bars[7]!.t, last: 150 }).price.highSinceEntry).toBe(150);
  expect(computeSnapshot({ ...base, daily: bars }).price.highSinceEntry).toBeNull();
});

test("the opening range is today's first 15-minute bar, once it has closed", () => {
  const first: Bar = { t: "2026-12-08T14:30:00Z", o: 100, h: 102, l: 99, c: 101, v: 1000 };
  const snap = computeSnapshot({ ...base, daily: [...history(30), todayBar()], sessionBars: [first] });
  expect(snap.openingRange).toEqual({ high: 102, low: 99 });
  expect(snap.vsOpeningRangeHighPct).toBeCloseTo((105 / 102 - 1) * 100);
  const forming = computeSnapshot({ ...base, daily: [...history(30), todayBar()], sessionBars: [first], now: new Date("2026-12-08T14:40:00Z") });
  expect(forming.openingRange).toBeNull();
  const late = computeSnapshot({ ...base, daily: [...history(30), todayBar()], sessionBars: [{ ...first, t: "2026-12-08T14:45:00Z" }] });
  expect(late.openingRange).toBeNull();
});
