import { eq } from "drizzle-orm";
import { type RiskOverrides, saveRiskOverrides } from "../risk/settings";
import { expect, test } from "bun:test";
import { createApp, type AppDeps } from "../app";
import { createFakeAlpaca } from "../alpaca/fake";
import { AlpacaError, type NewsItem } from "../alpaca/types";
import { openDb } from "../db";
import { equitySnapshots, lessons, orders, runs, theses } from "../db/schema";
import { getSetting, setSetting } from "../db/settings";
import type { Decider, Intent } from "../decider/types";
import { createFakeLlm } from "../llm/fake";
import { LlmError, type LlmRequest } from "../llm/types";
import type { RunOutcome } from "../scheduler/runner";
import type { Slot } from "../scheduler/schedule";
import { TEST_FIELDS, TEST_SESSION, dailyHistory, eventsOf, fakeSectors, testConfig } from "../testing";
import { closeThesis, createThesis, getOpenThesisBySymbol, getThesis, listTheses, markEntered, swapsSince } from "../thesis/store";
import { createRunHandler } from "./run";

const keep = { verdict: "keep", action: "none", trimFraction: null, swapFor: null, whatChanged: "nothing", reason: "intact", confidence: 0.7, revision: null };
const draft = (over: Record<string, unknown> = {}, enterNow = true) => ({
  bearCase: "the move could fade", decision: "thesis", reason: "clean catalyst", enterNow, swapFor: null,
  thesis: {
    catalyst: "Raised guidance", rationale: "Estimates move up", horizon: "days", reviewBy: "2026-12-15", entryMaxPrice: 101, targetPrice: 112,
    stopPrice: 96, invalidation: ["Guidance walked back"], confidence: 0.7, ...over,
  },
});
const headline = (id: number, symbol: string, createdAt = "2026-12-08T14:50:00.000Z"): NewsItem => ({
  id, createdAt, headline: `${symbol} raises guidance`, summary: "Full-year outlook lifted.", source: "benzinga", url: "https://x", symbols: [symbol],
});

function setup(opts: { env?: Record<string, string>; deciderFor?: AppDeps["deciderFor"]; sectors?: Record<string, string> } = {}) {
  const db = openDb(":memory:");
  const fake = createFakeAlpaca({
    assets: ["XYZ", "ABC", "SPY", "QQQ", "IWM"].map((symbol) => ({ symbol, tradable: true, status: "active", exchange: "NASDAQ" })),
    dailyBars: { XYZ: dailyHistory(30), ABC: dailyHistory(30), SPY: dailyHistory(60, 600), QQQ: dailyHistory(60, 500), IWM: dailyHistory(60, 200) },
    trades: { XYZ: 100, ABC: 100, SPY: 606, QQQ: 500, IWM: 200 },
    calendar: [{ date: "2026-12-07", open: "2026-12-07T14:30:00.000Z", close: "2026-12-07T21:00:00.000Z" }, TEST_SESSION],
  });
  const clock = { t: new Date("2026-12-08T15:00:05.000Z") };
  fake.state.clock.now = clock.t.toISOString();
  const answers: { triage: unknown; drafts: Record<string, unknown>; reviews: Record<string, unknown>; postmortem: unknown } = {
    triage: null, drafts: {}, reviews: {}, postmortem: { expected: "A re-rating", happened: "It ran to the target", lesson: "Guidance raises follow through." },
  };
  const llm = createFakeLlm((req: LlmRequest<unknown>) => {
    const answer =
      req.purpose === "triage"
        ? (answers.triage ?? {
            items: (JSON.parse(req.user).candidates as Array<{ symbol: string }>).map((c) => ({
              symbol: c.symbol, sameCompany: true, pick: true, material: true, direction: "bullish", novelty: "new", reason: "real catalyst",
            })),
          })
        : req.purpose === "thesis.draft" ? (answers.drafts[req.symbol!] ?? draft())
        : req.purpose === "postmortem" ? answers.postmortem
        : (answers.reviews[req.symbol!] ?? keep);
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const alerts: string[] = [];
  const sectors = fakeSectors(opts.sectors);
  const app = createApp(testConfig({ DRY_RUN: "false", ...opts.env }), {
    db, trading: fake.trading, marketData: fake.marketData, news: fake.news, llm, now: () => clock.t, sleep: async () => {},
    alerts: { send: async (title) => void alerts.push(title) }, sectors,
    ...(opts.deciderFor ? { deciderFor: opts.deciderFor } : {}),
  });
  const handler = createRunHandler(app.deps);
  let runId = 0;
  const tick = (slot: Partial<Slot> = {}): Promise<RunOutcome> =>
    handler({
      id: ++runId, session: TEST_SESSION,
      slot: { kind: "tick", scheduledFor: clock.t.toISOString(), canTrade: true, isLastTick: false, ...slot },
    });
  const advance = (minutes: number) => {
    clock.t = new Date(clock.t.getTime() + minutes * 60_000);
    fake.state.clock.now = clock.t.toISOString();
  };
  const types = (run?: number) => eventsOf(db).filter((e) => run === undefined || e.runId === run).map((e) => e.type);
  const openStops = (symbol: string) => fake.state.orders.filter((o) => o.symbol === symbol && o.type === "stop" && o.status === "accepted");
  return { db, fake, clock, answers, llm, alerts, sectors, app, tick, advance, types, openStops, events: () => eventsOf(db) };
}

/** True when `wanted` appears in `all` in this order (other items may sit between). */
const inOrder = (all: string[], wanted: string[]): boolean => {
  let i = 0;
  for (const item of all) if (item === wanted[i]) i++;
  return i === wanted.length;
};

test("first tick: news → triage → draft with enterNow → sized order → active thesis with a stop", async () => {
  const s = setup();
  s.fake.state.news = [headline(1, "XYZ")];
  const outcome = await s.tick();
  expect(getOpenThesisBySymbol(s.db, "XYZ")).toMatchObject({ status: "active", qty: 49, entryPrice: 100, entryStopPrice: 96, current: { newsIds: [1] } });
  expect(s.openStops("XYZ").map((o) => [o.qty, o.stopPrice])).toEqual([[49, 96]]);
  expect(s.llm.calls.map((c) => c.purpose)).toEqual(["triage", "thesis.draft"]);
  expect(inOrder(s.types(1), ["run.started", "news.ingested", "triage.result", "thesis.created", "order.submitted", "order.filled", "run.finished"])).toBe(true);
  expect(outcome.status).toBe("ok");
  expect(outcome.summary).toMatchObject({
    newsInserted: 1, candidates: 1, reviews: 0, drafts: 1, intents: 1, ordersSubmitted: 2, rejections: 0, llmFailures: 0,
  });
});

test("second tick: review says exit → stop cancelled, market sell, thesis closed as thesis_exit", async () => {
  const s = setup();
  s.fake.state.news = [headline(1, "XYZ")];
  await s.tick();
  const thesis = getOpenThesisBySymbol(s.db, "XYZ")!;
  s.advance(15);
  s.fake.state.trades.XYZ = 97;
  s.answers.reviews.XYZ = { ...keep, action: "exit", reason: "guidance withdrawn" };
  const outcome = await s.tick();
  expect(s.llm.calls.slice(2).map((c) => [c.purpose, c.tier])).toEqual([["thesis.review", "strong"]]);
  expect(getThesis(s.db, thesis.id)).toMatchObject({ status: "closed", closeReason: "thesis_exit", exitPrice: 97, qty: 0 });
  expect(s.fake.state.positions).toEqual([]);
  expect(s.openStops("XYZ")).toEqual([]);
  expect(s.db.select().from(orders).all().map((o) => [o.role, o.status])).toEqual([["entry", "filled"], ["stop", "canceled"], ["exit", "filled"]]);
  expect(outcome.summary).toMatchObject({ newsInserted: 0, candidates: 0, reviews: 1, intents: 1, ordersSubmitted: 1 });
});

test("a position up 1.5R gets its stop trailed by code, at the broker too, while the model only said keep", async () => {
  const s = setup();
  s.fake.state.news = [headline(1, "XYZ")];
  await s.tick();
  const thesis = getOpenThesisBySymbol(s.db, "XYZ")!;
  s.advance(15);
  s.fake.state.trades.XYZ = 110; // entry 100, stop 96: 2.5R up
  await s.tick();
  const stop = getThesis(s.db, thesis.id)!.current.stopPrice;
  expect(stop).toBeGreaterThanOrEqual(100);
  expect(stop).toBeLessThanOrEqual(110 * 0.99);
  expect(s.types(2)).toContain("stop.trailed");
  expect(s.openStops("XYZ").map((o) => [o.qty, o.stopPrice])).toEqual([[49, stop]]);
  // A third run at the same price moves nothing.
  s.advance(15);
  await s.tick();
  expect(s.types(3)).not.toContain("stop.trailed");
});

test("the market regime is logged every run", async () => {
  const s = setup();
  await s.tick();
  expect(s.events().find((e) => e.type === "market.regime")).toMatchObject({ data: { regime: "risk_on" } });
});

test("a rejected intent emits risk.rejected with the rule and submits nothing", async () => {
  const s = setup();
  s.fake.state.news = [headline(1, "XYZ")];
  s.answers.drafts.XYZ = draft({ stopPrice: 99.9 });
  const outcome = await s.tick();
  const rejected = s.events().filter((e) => e.type === "risk.rejected");
  expect(rejected.map((e) => [e.symbol, (e.data as { rule: string }).rule])).toEqual([["XYZ", "stop_invalid"]]);
  expect(s.fake.state.orders).toEqual([]);
  expect(getOpenThesisBySymbol(s.db, "XYZ")!.status).toBe("watching");
  expect(outcome).toMatchObject({ status: "ok", summary: { rejections: 1, ordersSubmitted: 0 } });
});

test("premarket run reviews and drafts but submits no orders", async () => {
  const s = setup();
  s.fake.state.news = [headline(1, "XYZ")];
  s.fake.state.clock.isOpen = false;
  createThesis(s.db, { symbol: "ABC", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: s.clock.t });
  s.answers.reviews.ABC = { ...keep, action: "enter" };
  const outcome = await s.tick({ kind: "premarket", canTrade: false });
  expect(s.llm.calls.map((c) => c.purpose).sort()).toEqual(["thesis.draft", "thesis.review", "triage"]);
  expect(s.fake.state.orders).toEqual([]);
  expect(s.events().filter((e) => e.type === "intent.deferred").map((e) => e.symbol).sort()).toEqual(["ABC", "XYZ"]);
  expect(listTheses(s.db, "watching").map((t) => t.symbol).sort()).toEqual(["ABC", "XYZ"]);
  expect(outcome.summary).toMatchObject({ intents: 2, ordersSubmitted: 0 });
});

test("a tick while the market is closed does not trade either", async () => {
  const s = setup();
  s.fake.state.news = [headline(1, "XYZ")];
  s.fake.state.clock.isOpen = false;
  await s.tick();
  expect(s.fake.state.orders).toEqual([]);
  expect(s.types()).toContain("intent.deferred");
});

test("kill switch off: pipeline runs, order.blocked emitted, no orders", async () => {
  const s = setup();
  s.fake.state.news = [headline(1, "XYZ")];
  setSetting(s.db, "trading_enabled", "false");
  await s.tick();
  expect(s.llm.calls.map((c) => c.purpose)).toEqual(["triage", "thesis.draft"]);
  expect(s.events().filter((e) => e.type === "order.blocked").map((e) => (e.data as { reason: string }).reason)).toEqual(["kill_switch"]);
  expect(s.fake.state.orders).toEqual([]);
});

test("dry run blocks orders and stops, even in a run that could not trade anyway", async () => {
  const s = setup({ env: { DRY_RUN: "true" } });
  s.fake.state.positions = [{ symbol: "ABC", qty: 3, avgEntryPrice: 90, marketValue: 300, currentPrice: 100, unrealizedPlPct: 11 }];
  s.fake.state.news = [headline(1, "XYZ")];
  await s.tick();
  expect(s.events().filter((e) => e.type === "order.blocked").map((e) => (e.data as { reason: string }).reason)).toEqual(["dry_run"]);
  s.advance(15);
  s.fake.state.clock.isOpen = false;
  await s.tick({ kind: "postclose", canTrade: false });
  expect(getOpenThesisBySymbol(s.db, "ABC")!.status).toBe("active"); // adopted, but no stop was sent
  expect(s.fake.state.orders).toEqual([]);
});

test("sells are processed before buys", async () => {
  const intents: Intent[] = [];
  const decider: Decider = { decide: async () => intents };
  const s = setup({ deciderFor: () => decider });
  const buyMe = createThesis(s.db, { symbol: "XYZ", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: s.clock.t });
  const sellMe = markEntered(s.db, createThesis(s.db, { symbol: "ABC", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: s.clock.t }).id, {
    price: 100, qty: 10, now: s.clock.t,
  });
  s.fake.state.positions = [{ symbol: "ABC", qty: 10, avgEntryPrice: 100, marketValue: 1000, currentPrice: 100, unrealizedPlPct: 0 }];
  intents.push(
    { thesisId: buyMe.id, symbol: "XYZ", action: "enter", trimFraction: null, reason: "go", source: "review", closeReason: null },
    { thesisId: sellMe.id, symbol: "ABC", action: "exit", trimFraction: null, reason: "done", source: "review", closeReason: "thesis_exit" }
  );
  await s.tick();
  const traded = s.fake.state.orders.filter((o) => o.type !== "stop").map((o) => [o.side, o.symbol]);
  expect(traded).toEqual([["sell", "ABC"], ["buy", "XYZ"]]);
});

test("buys run in order of confidence and share one cash budget", async () => {
  const intents: Intent[] = [];
  const s = setup({ deciderFor: () => ({ decide: async () => intents }) });
  s.fake.state.account.cash = 6000;
  const low = createThesis(s.db, { symbol: "XYZ", fields: { ...TEST_FIELDS, confidence: 0.65 }, runId: 0, catalystPrice: 100, now: s.clock.t });
  const high = createThesis(s.db, { symbol: "ABC", fields: { ...TEST_FIELDS, confidence: 0.9 }, runId: 0, catalystPrice: 100, now: s.clock.t });
  for (const t of [low, high]) intents.push({ thesisId: t.id, symbol: t.symbol, action: "enter", trimFraction: null, reason: "go", source: "review", closeReason: null });
  await s.tick();
  const buys = s.fake.state.orders.filter((o) => o.side === "buy").map((o) => [o.symbol, o.qty]);
  expect(buys).toEqual([["ABC", 49], ["XYZ", 10]]);
});

/** Two watched theses and a decider that buys both; `during` runs while the model is "thinking". */
function twoBuys(during: (s: ReturnType<typeof setup>) => void, sectors?: Record<string, string>) {
  const intents: Intent[] = [];
  const s = setup({ sectors, deciderFor: () => ({ decide: async () => (during(s), intents) }) });
  for (const [symbol, confidence] of [["XYZ", 0.9], ["ABC", 0.7]] as const) {
    const t = createThesis(s.db, { symbol, fields: { ...TEST_FIELDS, confidence }, runId: 0, catalystPrice: 100, now: s.clock.t });
    intents.push({ thesisId: t.id, symbol, action: "enter", trimFraction: null, reason: "go", source: "review", closeReason: null });
  }
  const bought = () => s.fake.state.orders.filter((o) => o.side === "buy").map((o) => o.symbol);
  const rules = () => s.events().filter((e) => e.type === "risk.rejected").map((e) => [e.symbol, (e.data as { rule: string }).rule]);
  return { s, bought, rules };
}

test("a price that fell while the model was deciding blocks the buy; one that rose does not", async () => {
  const { s, bought, rules } = twoBuys((s) => Object.assign(s.fake.state.trades, { XYZ: 99.5, ABC: 100.5 }));
  await s.tick();
  expect(bought()).toEqual(["ABC"]);
  expect(rules()).toEqual([["XYZ", "price_dropped"]]);
  expect(getOpenThesisBySymbol(s.db, "XYZ")!.status).toBe("watching"); // reviewed again next run, at the new price
});

test("each buy is priced right before its own order, not once for the whole run", async () => {
  const { s, bought, rules } = twoBuys(() => {});
  const submit = s.app.deps.trading.submitOrder;
  s.app.deps.trading.submitOrder = (req) => {
    if (req.symbol === "XYZ") s.fake.state.trades.ABC = 99; // falls while the first buy is being filled
    return submit(req);
  };
  await s.tick();
  expect(bought()).toEqual(["XYZ"]);
  expect(rules()).toEqual([["ABC", "price_dropped"]]);
});

test("a buy is blocked when its current price cannot be read", async () => {
  const { s, bought, rules } = twoBuys((s) => { delete s.fake.state.trades.XYZ; });
  await s.tick();
  expect(bought()).toEqual(["ABC"]);
  expect(rules()).toEqual([["XYZ", "no_price"]]);
});

test("an old price blocks only that buy, after waiting for a newer one", async () => {
  const { s, bought, rules } = twoBuys((s) => { s.fake.state.tradeTimes.XYZ = "2026-12-08T14:57:00.000Z"; });
  const waits: number[] = [];
  s.app.deps.sleep = async (ms) => void waits.push(ms);
  await s.tick();
  expect(bought()).toEqual(["ABC"]);
  expect(rules()).toEqual([["XYZ", "price_stale"]]);
  expect(waits).toEqual([5000, 5000]);
});

test("a new trade that prints during the wait is used", async () => {
  const { s, bought, rules } = twoBuys((s) => { s.fake.state.tradeTimes.XYZ = "2026-12-08T14:57:00.000Z"; });
  s.app.deps.sleep = async () => { delete s.fake.state.tradeTimes.XYZ; s.fake.state.trades.XYZ = 99; };
  await s.tick();
  expect(bought()).toEqual(["ABC"]);
  expect(rules()).toEqual([["XYZ", "price_dropped"]]);
});

test("a fall that shows only in the bid and ask blocks the buy", async () => {
  const { s, bought, rules } = twoBuys((s) => { s.fake.state.quotes.XYZ = { bid: 99.4, ask: 99.5 }; });
  await s.tick();
  expect(bought()).toEqual(["ABC"]);
  expect(rules()).toEqual([["XYZ", "price_dropped"]]);
});

test("entries approved earlier in the run count toward the position limit", async () => {
  const intents: Intent[] = [];
  const s = setup({ deciderFor: () => ({ decide: async () => intents }) });
  saveRiskOverrides(s.db, { maxOpenPositions: 1 });
  for (const symbol of ["XYZ", "ABC"]) {
    const t = createThesis(s.db, { symbol, fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: s.clock.t });
    intents.push({ thesisId: t.id, symbol, action: "enter", trimFraction: null, reason: "go", source: "review", closeReason: null });
  }
  await s.tick();
  expect(s.fake.state.orders.filter((o) => o.side === "buy").length).toBe(1);
  expect(s.events().filter((e) => e.type === "risk.rejected").map((e) => (e.data as { rule: string }).rule)).toEqual(["max_open_positions"]);
});

test("the sector cap counts entries approved earlier in the run; another sector is not affected", async () => {
  const intents: Intent[] = [];
  const s = setup({ deciderFor: () => ({ decide: async () => intents }), sectors: { XYZ: "Technology", ABC: "Technology" } });
  saveRiskOverrides(s.db, { maxPositionsPerSector: 1 });
  for (const symbol of ["XYZ", "ABC"]) {
    const t = createThesis(s.db, { symbol, fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: s.clock.t });
    intents.push({ thesisId: t.id, symbol, action: "enter", trimFraction: null, reason: "go", source: "review", closeReason: null });
  }
  await s.tick();
  expect(s.fake.state.orders.filter((o) => o.side === "buy").map((o) => o.symbol)).toEqual(["XYZ"]);
  expect(s.events().filter((e) => e.type === "risk.rejected").map((e) => (e.data as { rule: string }).rule)).toEqual(["sector_cap"]);
  expect(s.types(1)).toContain("sectors.refreshed");
});

test("a failed sector download does not fail the run", async () => {
  const s = setup();
  s.sectors.fail = true;
  s.fake.state.news = [headline(1, "XYZ")];
  const outcome = await s.tick();
  expect(outcome.status).toBe("ok");
  expect(s.types(1)).toContain("sectors.refresh_failed");
  expect(getOpenThesisBySymbol(s.db, "XYZ")).toMatchObject({ status: "active" });
});

test("an intent for a thesis that no longer exists is dropped", async () => {
  const s = setup({
    deciderFor: () => ({
      decide: async () => [{ thesisId: 999, symbol: "EVIL", action: "enter", trimFraction: null, reason: "x", source: "review", closeReason: null }],
    }),
  });
  const outcome = await s.tick();
  expect(s.fake.state.orders).toEqual([]);
  expect(s.types()).toContain("intent.dropped");
  expect(outcome.status).toBe("ok");
});

test("wrap-up writes an equity snapshot and sets the benchmark once", async () => {
  const s = setup();
  await s.tick();
  expect(s.db.select().from(equitySnapshots).all()).toMatchObject([
    { runId: 1, ts: "2026-12-08T15:00:05.000Z", equity: 100_000, cash: 100_000, invested: 0, spyPrice: 606 },
  ]);
  expect(getSetting(s.db, "benchmark_start")).toBe("2026-12-08T15:00:05.000Z");
  expect(getSetting(s.db, "benchmark_spy_price")).toBe("606");
  expect(getSetting(s.db, "benchmark_equity")).toBe("100000");
  s.advance(15);
  s.fake.state.trades.SPY = 612;
  await s.tick();
  expect(s.db.select().from(equitySnapshots).all().map((r) => r.spyPrice)).toEqual([606, 612]);
  expect(getSetting(s.db, "benchmark_spy_price")).toBe("606");
});

test("Alpaca failing in preflight fails the run and leaves no orders", async () => {
  const s = setup();
  s.fake.state.news = [headline(1, "XYZ")];
  s.fake.state.failNext.getAccount = new AlpacaError(500, "GET /v2/account → 500: boom");
  await expect(s.tick()).rejects.toThrow("boom");
  expect(s.fake.state.orders).toEqual([]);
  expect(s.llm.calls).toEqual([]);
});

test("through the runner: a failed run alerts once, and the next successful run sends Recovered with no duplicate orders", async () => {
  const s = setup();
  s.fake.state.news = [headline(1, "XYZ")];
  // The broker goes down right after the entry and its stop are placed: the wrap-up's account call fails.
  const realGetAccount = s.app.deps.trading.getAccount;
  let accountCalls = 0;
  s.app.deps.trading.getAccount = async () => {
    if (++accountCalls === 3) throw new AlpacaError(503, "GET /v2/account → 503: unavailable");
    return realGetAccount();
  };
  await s.app.runner.poll();
  const rows = () => s.db.select().from(runs).orderBy(runs.id).all();
  expect(rows().map((r) => [r.status, r.error])).toEqual([["failed", "GET /v2/account → 503: unavailable"]]);
  expect(s.alerts.filter((a) => a === "Run failed").length).toBe(1);
  expect(s.fake.state.orders.map((o) => o.type)).toEqual(["limit", "stop"]);

  s.advance(15);
  await s.app.runner.poll();
  expect(rows().map((r) => r.status)).toEqual(["failed", "ok"]);
  expect(s.alerts.filter((a) => a === "Recovered").length).toBe(1);
  expect(s.alerts.filter((a) => a === "Run failed").length).toBe(1);
  expect(s.fake.state.orders.map((o) => [o.type, o.status])).toEqual([["limit", "filled"], ["stop", "accepted"]]);
  expect(getOpenThesisBySymbol(s.db, "XYZ")).toMatchObject({ status: "active", qty: 49 });
});

test("an llm failure in one review yields status ok with llmFailures 1", async () => {
  const s = setup();
  createThesis(s.db, { symbol: "XYZ", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: s.clock.t });
  createThesis(s.db, { symbol: "ABC", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: s.clock.t });
  s.answers.reviews.XYZ = new LlmError("timeout", "model timed out");
  const outcome = await s.tick();
  expect(outcome).toMatchObject({ status: "ok", summary: { reviews: 1, llmFailures: 1 } });
});

test("a broker refusing an order makes the run partial", async () => {
  const s = setup();
  s.fake.state.news = [headline(1, "XYZ")];
  s.fake.state.failNext.submitOrder = new AlpacaError(403, "insufficient buying power");
  const outcome = await s.tick();
  expect(outcome.status).toBe("partial");
  expect(getOpenThesisBySymbol(s.db, "XYZ")!.status).toBe("watching");
});

test("a stopped-out symbol cannot be re-entered the same day", async () => {
  const intents: Intent[] = [];
  const s = setup({ deciderFor: () => ({ decide: async () => intents }) });
  const old = markEntered(s.db, createThesis(s.db, { symbol: "XYZ", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: s.clock.t }).id, {
    price: 100, qty: 10, now: s.clock.t,
  });
  const { closeThesis } = await import("../thesis/store");
  closeThesis(s.db, old.id, "stop", { exitPrice: 96, now: new Date("2026-12-08T14:40:00.000Z") });
  const again = createThesis(s.db, { symbol: "XYZ", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: s.clock.t });
  intents.push({ thesisId: again.id, symbol: "XYZ", action: "enter", trimFraction: null, reason: "go", source: "review", closeReason: null });
  await s.tick();
  expect(s.events().filter((e) => e.type === "risk.rejected").map((e) => (e.data as { rule: string }).rule)).toEqual(["cooldown"]);
});

test("the daily loss limit alerts once a day", async () => {
  const s = setup();
  s.fake.state.account.equity = 97_500;
  await s.tick();
  s.advance(15);
  await s.tick();
  expect(s.alerts.filter((a) => a === "Daily loss limit hit").length).toBe(1);
});

test("a postclose run skips discovery", async () => {
  const s = setup();
  s.fake.state.news = [headline(1, "XYZ")];
  s.fake.state.clock.isOpen = false;
  const outcome = await s.tick({ kind: "postclose", canTrade: false });
  expect(s.llm.calls).toEqual([]);
  expect(outcome.summary).toMatchObject({ newsInserted: 1, candidates: 0 });
});

/** A trade opened and closed during the test session, plus one that expired before the open. */
function closedTrades(s: ReturnType<typeof setup>) {
  const at = (hhmm: string) => new Date(`2026-12-08T${hhmm}:00.000Z`);
  const traded = createThesis(s.db, { symbol: "XYZ", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: at("14:40") });
  markEntered(s.db, traded.id, { price: 100, qty: 10, now: at("14:40") });
  closeThesis(s.db, traded.id, "thesis_exit", { exitPrice: 104, now: at("14:50") });
  const expired = createThesis(s.db, { symbol: "ABC", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: new Date("2026-12-03T15:00:00.000Z") });
  closeThesis(s.db, expired.id, "expired", { exitPrice: null, now: at("14:00") });
  s.fake.state.clock.isOpen = false;
}
const lessonRows = (s: ReturnType<typeof setup>) => s.db.select().from(lessons).orderBy(lessons.id).all().map((l) => [l.symbol, l.outcome, l.returnPct]);

test("a postclose run writes a post-mortem for each thesis closed without one and sends the daily summary", async () => {
  const s = setup();
  closedTrades(s);
  const outcome = await s.tick({ kind: "postclose", canTrade: false });
  expect(s.llm.calls.map((c) => [c.purpose, c.symbol])).toEqual([["postmortem", "XYZ"], ["postmortem", "ABC"]]);
  expect(lessonRows(s)).toEqual([["XYZ", "win", 4], ["ABC", "not_entered", null]]);
  expect(s.alerts.filter((a) => a.startsWith("Daily summary"))).toEqual(["Daily summary: +0.00%"]);
  expect(outcome).toMatchObject({ status: "ok", summary: { llmFailures: 0 } });
});

test("a failed post-mortem counts as an llm failure and the summary still goes out", async () => {
  const s = setup();
  closedTrades(s);
  s.answers.postmortem = new LlmError("timeout", "slow");
  const outcome = await s.tick({ kind: "postclose", canTrade: false });
  expect(lessonRows(s)).toEqual([]);
  expect(s.alerts.filter((a) => a.startsWith("Daily summary")).length).toBe(1);
  expect(outcome).toMatchObject({ status: "partial", summary: { llmFailures: 2 } }); // no model call worked: not a healthy run
});

test("a tick writes no post-mortem and sends no daily summary", async () => {
  const s = setup();
  closedTrades(s);
  await s.tick();
  expect(s.llm.calls).toEqual([]);
  expect(s.alerts.filter((a) => a.startsWith("Daily summary"))).toEqual([]);
});

test("the kill switch thrown while the model is deciding stops the orders of that same run", async () => {
  let thesisId = 0;
  const s = setup({
    deciderFor: () => ({
      decide: async () => {
        setSetting(s.db, "trading_enabled", "false"); // someone hits the switch on the dashboard mid-run
        return [{ thesisId, symbol: "XYZ", action: "enter", trimFraction: null, reason: "go", source: "review", closeReason: null }];
      },
    }),
  });
  thesisId = createThesis(s.db, { symbol: "XYZ", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: s.clock.t }).id;
  await s.tick();
  expect(s.events().filter((e) => e.type === "order.blocked").map((e) => (e.data as { reason: string }).reason)).toEqual(["kill_switch"]);
  expect(s.fake.state.orders).toEqual([]);
});

test("a run in which every model call failed is partial, not ok", async () => {
  const s = setup();
  createThesis(s.db, { symbol: "XYZ", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: s.clock.t });
  createThesis(s.db, { symbol: "ABC", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: s.clock.t });
  s.answers.reviews.XYZ = new LlmError("timeout", "model timed out");
  s.answers.reviews.ABC = new LlmError("timeout", "model timed out");
  const outcome = await s.tick();
  expect(outcome).toMatchObject({ status: "partial", summary: { reviews: 0, llmFailures: 2 } });
});

test("a headline is shown to the reviews as new once, however long the run took to reach the news", async () => {
  const s = setup();
  createThesis(s.db, { symbol: "XYZ", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: new Date("2026-12-08T14:45:05.000Z") });
  s.fake.state.news = [headline(1, "XYZ")];
  const realClock = s.app.deps.trading.getClock;
  s.app.deps.trading.getClock = async () => {
    const clock = await realClock();
    s.advance(0.05); // preflight and reconcile take three seconds of wall clock before the news is stored
    return clock;
  };
  await s.tick();
  s.advance(15);
  await s.tick();
  const shown = s.llm.calls.filter((c) => c.purpose === "thesis.review").map((c) => (JSON.parse(c.user).news as Array<{ id: number }>).map((n) => n.id));
  expect(shown).toEqual([[1], []]);
});

test("a stop-out keeps the symbol out for the whole next trading day too", async () => {
  const intents: Intent[] = [];
  const s = setup({ deciderFor: () => ({ decide: async () => intents }) });
  const old = markEntered(s.db, createThesis(s.db, { symbol: "XYZ", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: s.clock.t }).id, {
    price: 100, qty: 10, now: s.clock.t,
  });
  closeThesis(s.db, old.id, "stop", { exitPrice: 96, now: new Date("2026-12-07T19:00:00.000Z") }); // yesterday afternoon
  const again = createThesis(s.db, { symbol: "XYZ", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: s.clock.t });
  intents.push({ thesisId: again.id, symbol: "XYZ", action: "enter", trimFraction: null, reason: "go", source: "review", closeReason: null });
  await s.tick();
  expect(s.events().filter((e) => e.type === "risk.rejected").map((e) => (e.data as { rule: string }).rule)).toEqual(["cooldown"]);
});

test("a loss breach survives an intraday recovery and expires on a different session date", async () => {
  const { s, bought, rules } = twoBuys(() => {});
  s.fake.state.account.equity = 98_000;
  await s.tick();
  s.fake.state.account.equity = 100_000;
  await s.tick();
  expect(bought()).toEqual([]);
  expect(rules().map((r) => r[1])).toEqual(Array(4).fill("daily_loss_limit"));
  expect(getSetting(s.db, "loss_halted_on")).toBe(TEST_SESSION.date);
  setSetting(s.db, "loss_halted_on", "2026-12-07");
  await s.tick();
  expect(bought()).toEqual(["XYZ", "ABC"]);
});

test("late model decisions cannot cross the entry cutoff, even if the run started in time", async () => {
  const { s, bought, rules } = twoBuys((s) => s.advance(6));
  s.advance(325); // 15:25 ET
  await s.tick();
  expect(bought()).toEqual([]);
  expect(rules()).toEqual([["XYZ", "entry_cutoff"], ["ABC", "entry_cutoff"]]);
});

test("an unfilled buy releases its cash, sector, position and daily entry slots", async () => {
  const { s, bought } = twoBuys(() => {}, { XYZ: "Tech", ABC: "Tech" });
  saveRiskOverrides(s.db, { maxEntriesPerDay: 1, maxOpenPositions: 1, maxPositionsPerSector: 1 });
  s.fake.state.account.cash = 5000;
  const submit = s.fake.trading.submitOrder;
  s.fake.trading.submitOrder = async (req) => {
    s.fake.state.fillMode = req.symbol === "XYZ" ? "none" : "full";
    return submit(req);
  };
  await s.tick();
  expect(bought()).toEqual(["XYZ", "ABC"]);
  expect(s.openStops("ABC")[0]?.qty).toBe(49);
});

test("partial buys retain only the filled cost and simulated buys still reserve capacity", async () => {
  const { s } = twoBuys(() => {});
  s.fake.state.account.cash = 5000;
  s.fake.state.fillMode = { partial: 10 };
  await s.tick();
  expect(s.fake.state.orders.filter((o) => o.side === "buy").map((o) => o.qty)).toEqual([49, 39]);
  const dry = twoBuys(() => {});
  dry.s.app.deps.config.dryRun = true;
  saveRiskOverrides(dry.s.db, { maxOpenPositions: 1 });
  await dry.s.tick();
  expect(dry.rules()).toEqual([["ABC", "max_open_positions"]]);
});

test("dry run outranks a disabled kill switch even for orphan cancellations", async () => {
  const s = setup({ env: { DRY_RUN: "true" } });
  setSetting(s.db, "trading_enabled", "false");
  s.fake.state.fillMode = "none";
  await s.fake.trading.submitOrder({ clientOrderId: "r0-t4-entry", symbol: "XYZ", side: "buy", type: "limit", qty: 5, limitPrice: 100, timeInForce: "day" });
  await s.tick();
  expect(s.types()).toContain("reconcile.cancel_skipped");
  expect(await s.fake.trading.getOpenOrders()).toHaveLength(1);
});

test("review-only stop raises reach the broker immediately and use configured risk bounds", async () => {
  const s = setup();
  saveRiskOverrides(s.db, { minConfidence: 0.55, minStopPct: 0.02, maxStopPct: 0.12 });
  s.fake.state.news = [headline(1, "XYZ")];
  await s.tick();
  const call = s.llm.calls.find((c) => c.purpose === "thesis.draft")!;
  expect(JSON.parse(call.user).portfolio).toMatchObject({ minStopPct: 2, maxStopPct: 12, minConfidence: 0.55 });
  expect(call.system).toContain("portfolio.minConfidence");
  const revision = { stopPrice: 98, entryMaxPrice: null, targetPrice: null, confidence: null, invalidation: null, rationale: null, horizon: null, reviewBy: null };
  s.answers.reviews.XYZ = { ...keep, verdict: "revise", revision };
  await s.tick();
  expect(s.types(2)).not.toContain("stop.trailed");
  expect(s.openStops("XYZ").map((o) => o.stopPrice)).toEqual([98]);
});

test("a 30-session watch expires even when created months ago", async () => {
  const s = setup();
  saveRiskOverrides(s.db, { watchTtlTradingDays: 30 });
  s.fake.state.calendar = dailyHistory(45).map((b) => ({
    date: b.t.slice(0, 10), open: b.t.replace("05:00", "14:30"), close: b.t.replace("05:00", "21:00"),
  })).filter((d) => ![0, 6].includes(new Date(d.open).getUTCDay()));
  const t = createThesis(s.db, { symbol: "XYZ", fields: TEST_FIELDS, runId: 0, catalystPrice: 100, now: new Date("2026-08-01") });
  await s.tick();
  expect(getThesis(s.db, t.id)?.closeReason).toBe("expired");
});

test("a fresh account breach between two buys latches the halt before the second submission", async () => {
  const { s, bought, rules } = twoBuys(() => {});
  const submit = s.fake.trading.submitOrder;
  s.fake.trading.submitOrder = async (req) => {
    if (req.side === "buy") s.fake.state.account.equity = 97_900;
    return submit(req);
  };
  await s.tick();
  expect(bought()).toEqual(["XYZ"]);
  expect(rules()).toEqual([["ABC", "daily_loss_limit"]]);
  expect(getSetting(s.db, "loss_halted_on")).toBe(TEST_SESSION.date);
});

/** A full account (one slot) holding ABC since yesterday, and a decider that wants XYZ in its place. */
function swap(over: { hold?: number; confidence?: number; risk?: RiskOverrides; swapFor?: string | null; env?: Record<string, string>; during?: (s: ReturnType<typeof setup>) => void } = {}) {
  const intents: Intent[] = [];
  const s = setup({ env: over.env, deciderFor: () => ({ decide: async () => (over.during?.(s), intents) }) });
  saveRiskOverrides(s.db, { maxOpenPositions: 1, swapMinHoldDays: 1, ...over.risk });
  s.fake.state.account.cash = 20;
  const old = createThesis(s.db, { symbol: "ABC", fields: { ...TEST_FIELDS, confidence: over.hold ?? 0.5 }, runId: 0, catalystPrice: 100, now: s.clock.t });
  markEntered(s.db, old.id, { price: 100, qty: 40, now: new Date("2026-12-07T15:00:00.000Z") });
  s.fake.state.positions = [{ symbol: "ABC", qty: 40, avgEntryPrice: 100, marketValue: 4000, currentPrice: 100, unrealizedPlPct: 0 }];
  const next = createThesis(s.db, { symbol: "XYZ", fields: { ...TEST_FIELDS, confidence: over.confidence ?? 0.7 }, runId: 0, catalystPrice: 100, now: s.clock.t });
  intents.push({ thesisId: next.id, symbol: "XYZ", action: "enter", trimFraction: null, reason: "better", source: "draft", closeReason: null, swapFor: over.swapFor === undefined ? "ABC" : over.swapFor });
  const traded = () => s.fake.state.orders.filter((o) => o.type !== "stop").map((o) => [o.side, o.symbol, o.qty]);
  const refused = () => s.events().filter((e) => e.type === "risk.rejected").map((e) => e.data as { rule: string; swapRefused: string | null });
  return { s, old, next, traded, refused };
}

test("a full account sells the named holding, then buys with the proceeds, and protects the new position", async () => {
  const { s, old, next, traded, refused } = swap();
  const outcome = await s.tick();
  expect(outcome.status).toBe("ok");
  // $20 of cash plus $4,000 from the sale buys 40 shares at a limit of $100.20.
  expect(traded()).toEqual([["sell", "ABC", 40], ["buy", "XYZ", 40]]);
  expect(getThesis(s.db, old.id)).toMatchObject({ status: "closed", closeReason: "swapped", exitPrice: 100 });
  expect(getThesis(s.db, next.id)).toMatchObject({ status: "active", qty: 40 });
  expect(s.openStops("XYZ").map((o) => o.qty)).toEqual([40]);
  expect(s.openStops("ABC")).toEqual([]);
  expect(refused()).toEqual([]);
});

test("a swap is refused, and nothing is sold, when a condition for it is not met", async () => {
  for (const [over, why] of [
    [{ hold: 0.65 }, "is not 0.1 above"],
    [{ risk: { swapMinHoldDays: 2 } }, "a swap needs 2"],
    [{ swapFor: "NOPE" }, "NOPE is not held"],
    [{ risk: { maxPositionPct: 0.0005 } }, "zero_size"],
  ] as const) {
    const { s, old, traded, refused } = swap(over);
    await s.tick();
    expect(traded()).toEqual([]);
    expect(refused()).toMatchObject([{ rule: "max_open_positions", swapRefused: expect.stringContaining(why) }]);
    expect(getThesis(s.db, old.id)!.status).toBe("active");
    expect(s.openStops("ABC").length).toBe(1);
  }
});

test("a buy refused for another reason never triggers the sale", async () => {
  const { s, traded, refused } = swap({ during: (s) => { s.fake.state.trades.XYZ = 99; } });
  await s.tick();
  expect(traded()).toEqual([]);
  expect(refused()).toMatchObject([{ rule: "price_dropped", swapRefused: null }]);
});

test("with room in the account the buy goes ahead and the named holding is kept", async () => {
  const { s, old, traded } = swap({ risk: { maxOpenPositions: 2 } });
  s.fake.state.account.cash = 50_000;
  await s.tick();
  expect(traded().map((o) => o[1])).toEqual(["XYZ"]);
  expect(getThesis(s.db, old.id)!.status).toBe("active");
});

test("a price that falls during the sale blocks the buy; the watch stays for the next run", async () => {
  const { s, next, traded, refused } = swap();
  const submit = s.app.deps.trading.submitOrder;
  s.app.deps.trading.submitOrder = (req) => {
    if (req.symbol === "ABC" && req.type === "market") s.fake.state.trades.XYZ = 99;
    return submit(req);
  };
  await s.tick();
  expect(traded()).toEqual([["sell", "ABC", 40]]);
  expect(refused()).toMatchObject([{ rule: "price_dropped" }]);
  expect(getThesis(s.db, next.id)!.status).toBe("watching");
});

test("one swap a day: the second is refused, and the stock just sold cannot be bought straight back", async () => {
  const { s, old } = swap();
  await s.tick();
  expect(swapsSince(s.db, TEST_SESSION.open)).toBe(1);
  const again = createThesis(s.db, { symbol: "ABC", fields: { ...TEST_FIELDS, confidence: 0.95 }, runId: 0, catalystPrice: 100, now: s.clock.t });
  expect(again.id).not.toBe(old.id);
  const intent: Intent = { thesisId: again.id, symbol: "ABC", action: "enter", trimFraction: null, reason: "back", source: "draft", closeReason: null, swapFor: "XYZ" };
  s.app.deps.deciderFor = () => ({ decide: async () => [intent] });
  s.advance(15);
  // Any hold time passes here, so the daily limit is what refuses it.
  saveRiskOverrides(s.db, { maxOpenPositions: 1, swapMinHoldDays: 1 });
  s.db.update(theses).set({ enteredAt: "2026-12-07T15:00:00.000Z" }).where(eq(theses.symbol, "XYZ")).run();
  await s.tick();
  const last = s.events().filter((e) => e.type === "risk.rejected").at(-1)!.data as { swapRefused: string };
  expect(last.swapRefused).toContain("1 swap(s) today");
  saveRiskOverrides(s.db, { maxOpenPositions: 5, swapMinHoldDays: 1 });
  s.advance(15);
  await s.tick();
  expect(s.events().filter((e) => e.type === "risk.rejected").at(-1)!.data).toMatchObject({ rule: "cooldown" });
});

test("a dry run logs both sides of a swap and sends neither", async () => {
  const { s, old, traded } = swap({ env: { DRY_RUN: "true" } });
  await s.tick();
  expect(traded()).toEqual([]);
  expect(s.events().filter((e) => e.type === "order.blocked").map((e) => e.symbol)).toEqual(["ABC", "XYZ"]);
  expect(getThesis(s.db, old.id)!.status).toBe("active");
});
