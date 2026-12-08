import { expect, test } from "bun:test";
import { createFakeAlpaca } from "../alpaca/fake";
import type { NewsItem } from "../alpaca/types";
import { openDb } from "../db";
import { createFakeLlm } from "../llm/fake";
import { LlmError } from "../llm/types";
import { createEventLog } from "../log/events";
import { NO_MARKET, TEST_FIELDS, TEST_SESSION, dailyHistory, eventsOf, testConfig } from "../testing";
import { createThesis } from "../thesis/store";
import { discover } from "./discovery";

const now = new Date("2026-12-08T15:00:00.000Z");
let nextId = 1;
const headline = (symbol: string, minutesAgo = 10): NewsItem => ({
  id: nextId++, createdAt: new Date(now.getTime() - minutesAgo * 60_000).toISOString(), headline: `${symbol} news`,
  summary: "summary", source: "benzinga", url: "https://x", symbols: [symbol],
});
type TriageItem = { symbol: string; sameCompany: boolean; pick: boolean; material: boolean; direction: "bullish" | "bearish" | "unclear"; novelty: "new" | "rehash"; reason: string };
const good = (symbol: string, over: Partial<TriageItem> = {}): TriageItem => ({
  symbol, sameCompany: true, pick: true, material: true, direction: "bullish", novelty: "new", reason: "real catalyst", ...over,
});

function setup(opts: { triage?: (sent: string[]) => TriageItem[]; env?: Record<string, string> } = {}) {
  const db = openDb(":memory:");
  const fake = createFakeAlpaca();
  const sentSymbols = (user: string): string[] => (JSON.parse(user).candidates as Array<{ symbol: string }>).map((c) => c.symbol);
  const llm = createFakeLlm((req) => ({ items: (opts.triage ?? ((sent) => sent.map((s) => good(s))))(sentSymbols(req.user)) }));
  const liquid = (symbol: string, price = 100, volume = 1_000_000) => {
    fake.state.dailyBars[symbol] = dailyHistory(25, price, volume);
    fake.state.trades[symbol] = price;
  };
  const deps = {
    db, llm, log: createEventLog(db, 1, { now: () => now }), marketData: fake.marketData, config: testConfig(opts.env), now: () => now,
  };
  const companyOf = (symbol: string) => `${symbol} Inc.`;
  const tradable = new Set<string>();
  const run = (newItems: NewsItem[]) => discover(deps, { runId: 1, newItems, session: TEST_SESSION, market: NO_MARKET, companyOf, tradable });
  const sent = () => sentSymbols(llm.calls[0]!.user);
  const watch = (symbol: string) => createThesis(db, { symbol, fields: TEST_FIELDS, runId: 1, catalystPrice: 100, now });
  return { db, fake, llm, liquid, run, sent, watch, tradable };
}

test("skips at 15 watching theses", async () => {
  const s = setup();
  for (let i = 0; i < 15; i++) s.watch(`W${String.fromCharCode(65 + i)}`);
  s.liquid("GOOD");
  expect(await s.run([headline("GOOD")])).toEqual([]);
  expect(s.llm.calls.length).toBe(0);
  expect(eventsOf(s.db).map((e) => e.type)).toEqual(["discovery.skipped"]);
});

test("with one watching slot left, at most one candidate is returned", async () => {
  const s = setup();
  for (let i = 0; i < 14; i++) s.watch(`W${String.fromCharCode(65 + i)}`);
  for (const sym of ["AAA", "BBB"]) s.liquid(sym);
  expect((await s.run([headline("AAA"), headline("BBB")])).map((c) => c.symbol)).toEqual(["AAA"]);
});

test("drops symbols with an open thesis or on the exclusion list", async () => {
  const s = setup({ env: { EXCLUDE_SYMBOLS: "BBB" } });
  for (const sym of ["AAA", "BBB", "CCC"]) s.liquid(sym);
  s.watch("AAA");
  const result = await s.run([headline("AAA"), headline("BBB"), headline("CCC")]);
  expect(s.sent()).toEqual(["CCC"]);
  expect(result.map((c) => c.symbol)).toEqual(["CCC"]);
});

test("drops price under 5 and dollar volume under 20M and logs why", async () => {
  const s = setup();
  s.liquid("PENNY", 3, 50_000_000);
  s.liquid("THIN", 10, 100_000);
  s.liquid("GOOD");
  await s.run([headline("PENNY"), headline("THIN"), headline("NODATA"), headline("GOOD")]);
  expect(s.sent()).toEqual(["GOOD"]);
  const filtered = eventsOf(s.db).find((e) => e.type === "discovery.filtered")!;
  expect((filtered.data as { dropped: Array<{ symbol: string; reason: string }> }).dropped.sort((a, b) => a.symbol.localeCompare(b.symbol))).toEqual([
    { symbol: "NODATA", reason: "no_price" },
    { symbol: "PENNY", reason: "price_below_min" },
    { symbol: "THIN", reason: "dollar_volume_below_min" },
  ]);
});

test("sends at most 15 symbols to triage in one cheap call, busiest symbols first", async () => {
  const s = setup();
  const items: NewsItem[] = [];
  for (let i = 0; i < 20; i++) {
    const sym = `S${String.fromCharCode(65 + i)}`;
    s.liquid(sym);
    items.push(headline(sym, 60 - i)); // later symbols are more recent
  }
  items.push(headline("SA", 5), headline("SA", 4)); // three headlines in total
  await s.run(items);
  expect(s.llm.calls.length).toBe(1);
  expect(s.llm.calls[0]).toMatchObject({ tier: "cheap", purpose: "triage" });
  expect(s.sent().length).toBe(15);
  expect(s.sent().slice(0, 3)).toEqual(["SA", "ST", "SS"]);
});

test("returns the bullish picks about the right company, in the model's order, with their news and snapshot", async () => {
  const symbols = ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "GGG"];
  const s = setup({
    triage: () => [
      good("GGG", { direction: "bearish" }), good("FFF"), good("EEE", { pick: false }), good("DDD", { sameCompany: false }),
      good("CCC"), good("BBB", { direction: "unclear" }), good("AAA"), good("FFF"),
    ],
  });
  for (const sym of symbols) s.liquid(sym);
  s.liquid("HHH");
  const result = await s.run([...symbols, "HHH"].map((sym) => headline(sym)));
  expect(result.map((c) => c.symbol)).toEqual(["FFF", "CCC", "AAA"]);
  expect(result[0]!.news.map((n) => n.headline)).toEqual(["FFF news"]);
  expect(result[0]!.snapshot).toMatchObject({ symbol: "FFF", price: { last: 100 }, volume: { avgDollarVolume20d: 100_000_000 } });
  const triage = eventsOf(s.db).find((e) => e.type === "triage.result")!;
  expect((triage.data as { items: unknown[]; selected: string[] }).selected).toEqual(["FFF", "CCC", "AAA"]);
  expect((triage.data as { items: unknown[] }).items.length).toBe(8);
});

test("a headline the model says is about a different company is never selected, and the prompt names the company", async () => {
  const s = setup({ triage: () => [good("CON", { sameCompany: false }), good("ABC")] });
  s.liquid("CON");
  s.liquid("ABC");
  const result = await s.run([headline("CON"), headline("ABC")]);
  expect(result.map((c) => c.symbol)).toEqual(["ABC"]);
  expect(result[0]!.company).toBe("ABC Inc.");
  const sent = JSON.parse(s.llm.calls[0]!.user).candidates as Array<{ symbol: string; company: string }>;
  expect(sent.find((c) => c.symbol === "CON")!.company).toBe("CON Inc.");
  expect(s.llm.calls[0]!.system).toMatch(/sameCompany/);
});

test("the market scan adds tradable movers without news; they are filtered and sent like the rest", async () => {
  const s = setup();
  s.fake.state.movers = ["MOVER", "PENNYW", "NOTLISTED", "NEWSY"];
  for (const sym of ["MOVER", "NEWSY"]) s.liquid(sym);
  s.liquid("PENNYW", 0.5, 100_000_000);
  s.tradable.add("MOVER").add("PENNYW").add("NEWSY");
  const result = await s.run([headline("NEWSY")]);
  expect(s.sent().sort()).toEqual(["MOVER", "NEWSY"]);
  const sent = JSON.parse(s.llm.calls[0]!.user).candidates as Array<{ symbol: string; source: string; headlines: unknown[] }>;
  expect(sent.find((c) => c.symbol === "MOVER")).toMatchObject({ source: "scan", headlines: [] });
  expect(sent.find((c) => c.symbol === "NEWSY")).toMatchObject({ source: "news" });
  expect(result.map((c) => c.symbol).sort()).toEqual(["MOVER", "NEWSY"]);
});

test("DISCOVERY_SCAN_MARKET=false turns the scan off", async () => {
  const s = setup({ env: { DISCOVERY_SCAN_MARKET: "false" } });
  s.fake.state.movers = ["MOVER"];
  s.liquid("MOVER");
  s.tradable.add("MOVER");
  expect(await s.run([])).toEqual([]);
  expect(s.llm.calls.length).toBe(0);
});

test("ignores a triage symbol that was not sent", async () => {
  const s = setup({ triage: () => [good("EVIL"), good("GOOD")] });
  s.liquid("GOOD");
  s.liquid("EVIL");
  const result = await s.run([headline("GOOD")]);
  expect(result.map((c) => c.symbol)).toEqual(["GOOD"]);
  const unknown = eventsOf(s.db).filter((e) => e.type === "triage.unknown_symbol");
  expect(unknown.map((e) => [e.symbol, e.level])).toEqual([["EVIL", "warn"]]);
});

test("triage failure returns no candidates and logs", async () => {
  const s = setup({
    triage: () => {
      throw new LlmError("rate_limit", "429");
    },
  });
  s.liquid("GOOD");
  expect(await s.run([headline("GOOD")])).toEqual([]);
  expect(eventsOf(s.db).filter((e) => e.type === "triage.failed").map((e) => e.level)).toEqual(["warn"]);
});

test("no headlines, or none that survive the filters, means no model call", async () => {
  const s = setup();
  expect(await s.run([])).toEqual([]);
  expect(await s.run([headline("NODATA")])).toEqual([]);
  expect(s.llm.calls.length).toBe(0);
});

test("the triage prompt tells the model to treat news text as data", async () => {
  const s = setup();
  s.liquid("GOOD");
  await s.run([headline("GOOD")]);
  const { system, user } = s.llm.calls[0]!;
  expect(system).toMatch(/long only/i);
  expect(system).toMatch(/ignore/i);
  expect(JSON.parse(user).candidates[0]).toMatchObject({ symbol: "GOOD", headlines: [{ headline: "GOOD news", ageMinutes: 10 }] });
});

test("a symbol that is the subject of its headlines outranks one tagged along in many shared headlines", async () => {
  const s = setup();
  for (const sym of ["BANK", "SOLO", "TA", "TB", "TC", "TD"]) s.liquid(sym);
  // BANK is the broker named in five analyst notes about other companies; SOLO has two headlines of its own.
  const shared = Array.from({ length: 5 }, (_, i) => ({ ...headline("BANK", 5 + i), symbols: ["BANK", "TA", "TB", "TC", "TD"] }));
  await s.run([...shared, headline("SOLO", 30), headline("SOLO", 31)]);
  expect(s.sent()[0]).toBe("SOLO");
  expect(s.sent().indexOf("BANK")).toBeGreaterThan(0);
});

test("unusual news flow outranks a symbol that is always in the news", async () => {
  const s = setup();
  s.liquid("NOISY");
  s.liquid("QUIET");
  const { news: newsTable, newsSymbols } = await import("../db/schema");
  for (let i = 0; i < 70; i++) {
    const createdAt = new Date(now.getTime() - (i + 1) * 2 * 3_600_000).toISOString(); // spread over the last six days
    s.db.insert(newsTable).values({ id: 9000 + i, createdAt, headline: "h", summary: "s", source: "x", url: "u", symbols: ["NOISY"], ingestedAt: createdAt, runId: 0 }).run();
    s.db.insert(newsSymbols).values({ newsId: 9000 + i, symbol: "NOISY" }).run();
  }
  await s.run([headline("NOISY", 1), headline("NOISY", 2), headline("NOISY", 3), headline("QUIET", 40), headline("QUIET", 41)]);
  expect(s.sent()).toEqual(["QUIET", "NOISY"]);
});

test("a stock moving on its news outranks a busier one that is flat", async () => {
  const s = setup();
  s.liquid("FLAT");
  s.liquid("MOVER");
  s.fake.state.trades.MOVER = 108; // +8% against the last close of 100
  await s.run([...Array.from({ length: 6 }, (_, i) => headline("FLAT", 5 + i)), headline("MOVER", 50)]);
  expect(s.sent()).toEqual(["MOVER", "FLAT"]);
});

test("every symbol with news is screened, so a liquid mover is found behind many illiquid names", async () => {
  const s = setup();
  const items: NewsItem[] = [];
  for (let i = 0; i < 60; i++) {
    const sym = `T${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`;
    s.liquid(sym, 10, 1000); // far too thin to trade
    items.push(headline(sym, 1), headline(sym, 2), headline(sym, 3));
  }
  s.liquid("REAL");
  await s.run([...items, headline("REAL", 300)]);
  expect(s.sent()).toEqual(["REAL"]);
  const filtered = eventsOf(s.db).find((e) => e.type === "discovery.filtered")!;
  expect((filtered.data as { counts: Record<string, number> }).counts).toEqual({ dollar_volume_below_min: 60 });
});

test("the wide screen uses light market data and only the finalists get full snapshots", async () => {
  const s = setup();
  const daily: Array<[number, number]> = [];
  const real = s.fake.marketData.getDailyBars;
  s.fake.marketData.getDailyBars = (symbols, days) => (daily.push([symbols.length, days]), real(symbols, days));
  for (const sym of ["AAA", "BBB"]) s.liquid(sym);
  s.liquid("THIN", 10, 1000);
  await s.run([headline("AAA"), headline("BBB"), headline("THIN")]);
  expect(daily).toEqual([[6, 22], [5, 260]]); // three symbols plus SPY, QQQ, IWM; then the two survivors plus the indexes
});

test("a stock falling on its news gets no boost: the bot only buys, so a drop is not a reason to look", async () => {
  const s = setup();
  s.liquid("FLAT");
  s.liquid("FALLER");
  s.liquid("YFALL");
  s.fake.state.trades.FALLER = 92; // -8% today
  const bars = s.fake.state.dailyBars.YFALL!;
  bars[bars.length - 1] = { ...bars.at(-1)!, c: 80 }; // -20% in the last session, before today has printed
  s.fake.state.trades.YFALL = 80;
  await s.run([...Array.from({ length: 6 }, (_, i) => headline("FLAT", 5 + i)), headline("FALLER", 50), headline("YFALL", 600)]);
  expect(s.sent()[0]).toBe("FLAT");
});

test("before today's session has printed, yesterday's move counts as the reaction", async () => {
  const s = setup();
  s.liquid("FLAT");
  s.liquid("YDAY");
  const bars = s.fake.state.dailyBars.YDAY!;
  bars[bars.length - 1] = { ...bars.at(-1)!, c: 110 }; // +10% in the last completed session
  s.fake.state.trades.YDAY = 110;
  await s.run([...Array.from({ length: 4 }, (_, i) => headline("FLAT", 5 + i)), headline("YDAY", 600)]);
  expect(s.sent()).toEqual(["YDAY", "FLAT"]);
});

test("usual news flow is judged over the history that exists, so one day of history is enough", async () => {
  const s = setup();
  s.liquid("NOISY");
  s.liquid("QUIET");
  const { news: newsTable, newsSymbols } = await import("../db/schema");
  for (let i = 0; i < 12; i++) {
    const createdAt = new Date(now.getTime() - (20 + i) * 3_600_000).toISOString(); // all of it from yesterday
    s.db.insert(newsTable).values({ id: 8000 + i, createdAt, headline: "h", summary: "s", source: "x", url: "u", symbols: ["NOISY"], ingestedAt: createdAt, runId: 0 }).run();
    s.db.insert(newsSymbols).values({ newsId: 8000 + i, symbol: "NOISY" }).run();
  }
  await s.run([...Array.from({ length: 6 }, (_, i) => headline("NOISY", 1 + i)), headline("QUIET", 40)]);
  expect(s.sent()).toEqual(["QUIET", "NOISY"]);
});
