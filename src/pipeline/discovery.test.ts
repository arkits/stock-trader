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
type TriageItem = { symbol: string; material: boolean; direction: "bullish" | "bearish" | "unclear"; novelty: "new" | "rehash"; reason: string };
const good = (symbol: string, over: Partial<TriageItem> = {}): TriageItem => ({
  symbol, material: true, direction: "bullish", novelty: "new", reason: "real catalyst", ...over,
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
  const run = (newItems: NewsItem[]) => discover(deps, { runId: 1, newItems, session: TEST_SESSION, market: NO_MARKET });
  const sent = () => sentSymbols(llm.calls[0]!.user);
  const watch = (symbol: string) => createThesis(db, { symbol, fields: TEST_FIELDS, runId: 1, catalystPrice: 100, now });
  return { db, fake, llm, liquid, run, sent, watch };
}

test("skips at 12 watching theses", async () => {
  const s = setup();
  for (let i = 0; i < 12; i++) s.watch(`W${String.fromCharCode(65 + i)}`);
  s.liquid("GOOD");
  expect(await s.run([headline("GOOD")])).toEqual([]);
  expect(s.llm.calls.length).toBe(0);
  expect(eventsOf(s.db).map((e) => e.type)).toEqual(["discovery.skipped"]);
});

test("with one watching slot left, at most one candidate is returned", async () => {
  const s = setup();
  for (let i = 0; i < 11; i++) s.watch(`W${String.fromCharCode(65 + i)}`);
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

test("returns at most 3 material bullish new symbols, in the model's order, with their news and snapshot", async () => {
  const symbols = ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "GGG"];
  const s = setup({
    triage: () => [
      good("GGG", { direction: "bearish" }), good("FFF"), good("EEE", { novelty: "rehash" }), good("DDD", { material: false }),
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
