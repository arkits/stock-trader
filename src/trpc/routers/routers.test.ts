import { expect, test } from "bun:test";
import { TRPCError } from "@trpc/server";
import { createFakeAlpaca } from "../../alpaca/fake";
import { AlpacaError } from "../../alpaca/types";
import { type AppDeps, createApp } from "../../app";
import { openDb } from "../../db";
import { equitySnapshots, events, llmCalls, news, orders, runs } from "../../db/schema";
import { getSetting, setSetting } from "../../db/settings";
import { createFakeLlm } from "../../llm/fake";
import { createEventLog } from "../../log/events";
import { TEST_FIELDS, TEST_SESSION, eventsOf, fakeSectors, testConfig } from "../../testing";
import { closeThesis, createThesis, insertLesson, markEntered, recordReview, reviseThesis } from "../../thesis/store";
import { RISK_DEFAULTS, RISK_LIMITS, getRisk } from "../../risk/settings";
import { createMirror } from "../../mirror/account";
import { createAppRouter } from ".";

const NOW = new Date("2026-12-08T15:00:00.000Z");
const at = (hhmm: string, day = "2026-12-08") => new Date(`${day}T${hhmm}:00.000Z`);
const keep = { verdict: "keep", action: "none", trimFraction: null, swapFor: null, whatChanged: "nothing", reason: "intact", confidence: 0.7, revision: null };

function setup(env: Record<string, string> = {}, overrides: Partial<AppDeps> = {}) {
  const db = openDb(":memory:");
  const fake = createFakeAlpaca({ calendar: [TEST_SESSION] });
  const app = createApp(testConfig(env), {
    db, trading: fake.trading, marketData: fake.marketData, news: fake.news, llm: createFakeLlm(() => keep),
    now: () => NOW, sleep: async () => {}, alerts: { send: async () => {} }, sectors: fakeSectors(), ...overrides,
  });
  const api = createAppRouter().createCaller(app);
  const run = (n: number, over: Partial<typeof runs.$inferInsert> = {}) =>
    db.insert(runs).values({
      kind: "tick", scheduledFor: at("14:30").toISOString().replace("14:30", `14:${String(30 + n).padStart(2, "0")}`), status: "ok", canTrade: true,
      startedAt: NOW.toISOString(), finishedAt: NOW.toISOString(), summary: { reviews: n }, ...over,
    }).returning({ id: runs.id }).get().id;
  const call = (over: Partial<typeof llmCalls.$inferInsert> = {}) =>
    db.insert(llmCalls).values({
      runId: 1, ts: NOW.toISOString(), provider: "claude-sdk", model: "claude-opus-5-5", tier: "strong", purpose: "thesis.review", symbol: "XYZ",
      thesisId: 1, systemPrompt: "SYSTEM", userPrompt: "USER", rawResponse: "RAW", parsed: { a: 1 }, ok: true, inputTokens: 1000, outputTokens: 100,
      costUsd: 0.05, latencyMs: 900, ...over,
    }).returning({ id: llmCalls.id }).get().id;
  return { db, fake, app, api, run, call };
}

/** Rejects with a tRPC error of the given code. */
async function expectCode(p: Promise<unknown>, code: TRPCError["code"]) {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(TRPCError);
  expect((err as TRPCError).code).toBe(code);
}

test("status.get reflects the kill switch; setTradingEnabled(false) flips it and logs settings.changed", async () => {
  const s = setup();
  const before = await s.api.status.get();
  expect(before).toMatchObject({
    running: false, lastRun: null, tradingEnabled: true, dryRun: true, provider: "claude-sdk",
    models: { cheap: "claude-haiku-5-5", strong: "claude-opus-5-5" }, marketOpen: true,
  });
  expect(before.dbSizeBytes).toBeGreaterThan(0);

  expect(await s.api.status.setTradingEnabled({ enabled: false })).toEqual({ tradingEnabled: false });
  expect(getSetting(s.db, "trading_enabled")).toBe("false");
  expect((await s.api.status.get()).tradingEnabled).toBe(false);
  expect(eventsOf(s.db).map((e) => [e.type, e.runId, e.data])).toEqual([["settings.changed", null, { key: "trading_enabled", value: "false" }]]);

  await s.api.status.setTradingEnabled({ enabled: true });
  expect((await s.api.status.get()).tradingEnabled).toBe(true);
});

test("status.get still answers when the broker clock is unreachable", async () => {
  const s = setup();
  s.fake.state.failNext.getClock = new AlpacaError(503, "down");
  expect((await s.api.status.get()).marketOpen).toBeNull();
});

test("status.runNow starts a manual run and returns its id; a second call while it runs is a conflict", async () => {
  // The run waits inside the decider until released, so "while it runs" does not depend on timing.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const s = setup({}, { deciderFor: () => ({ decide: async () => (await held, []) }) });
  const { runId } = await s.api.status.runNow();
  expect((await s.api.status.get()).running).toBe(true);
  await expectCode(s.api.status.runNow(), "CONFLICT");
  release();
  await s.app.runner.idle();
  const status = await s.api.status.get();
  expect(status.running).toBe(false);
  expect(status.lastRun).toMatchObject({ id: runId, kind: "manual", status: "ok" });
});

test("portfolio.overview joins each position to its thesis and returns the series in percent from the benchmark", async () => {
  const s = setup();
  const thesis = createThesis(s.db, { symbol: "XYZ", fields: TEST_FIELDS, runId: 1, catalystPrice: 100, now: at("14:40") });
  markEntered(s.db, thesis.id, { price: 100, qty: 50, now: at("14:40") });
  const position = (symbol: string) => ({ symbol, qty: 50, avgEntryPrice: 100, marketValue: 5150, currentPrice: 103, unrealizedPlPct: 3 });
  s.fake.state.positions = [position("XYZ"), position("ORPHAN")];
  setSetting(s.db, "benchmark_start", at("14:30", "2026-12-01").toISOString());
  setSetting(s.db, "benchmark_spy_price", "600");
  setSetting(s.db, "benchmark_equity", "100000");
  const snap = (ts: Date, equity: number, spyPrice: number | null) =>
    s.db.insert(equitySnapshots).values({ runId: 1, ts: ts.toISOString(), equity, cash: equity, invested: 0, spyPrice }).run();
  snap(at("14:30", "2026-12-01"), 100_000, 600);
  snap(at("14:45", "2026-12-02"), 101_000, 594);
  snap(at("15:00", "2026-12-03"), 99_500, null);

  const result = await s.api.portfolio.overview();
  expect(result.account).toEqual({ equity: 100_000, lastEquity: 100_000, cash: 100_000, tradingBlocked: false });
  expect(result.brokerError).toBeNull();
  expect(result.positions.map((p) => [p.symbol, p.thesis])).toEqual([
    ["XYZ", { id: thesis.id, rationale: "Estimates move up", targetPrice: 112, stopPrice: 96 }],
    ["ORPHAN", null],
  ]);
  expect(result.benchmarkStart).toBe("2026-12-01T14:30:00.000Z");
  expect(result.series).toEqual([
    { ts: "2026-12-01T14:30:00.000Z", botPct: 0, spyPct: 0 },
    { ts: "2026-12-02T14:45:00.000Z", botPct: 1, spyPct: -1 },
    { ts: "2026-12-03T15:00:00.000Z", botPct: -0.5, spyPct: null },
  ]);
});

test("portfolio.overview with the broker down still returns the series, with the error named", async () => {
  const s = setup();
  s.fake.state.failNext.getAccount = new AlpacaError(503, "down");
  const result = await s.api.portfolio.overview();
  expect(result).toMatchObject({ account: null, positions: [], series: [], benchmarkStart: null });
  expect(result.brokerError).toContain("503");
});

test("theses.list filters by status", async () => {
  const s = setup();
  createThesis(s.db, { symbol: "WATCH", fields: TEST_FIELDS, runId: 1, catalystPrice: 100, now: at("14:40") });
  const closed = createThesis(s.db, { symbol: "DONE", fields: TEST_FIELDS, runId: 1, catalystPrice: 100, now: at("14:40") });
  closeThesis(s.db, closed.id, "expired", { exitPrice: null, now: at("14:50") });
  expect((await s.api.theses.list({})).map((t) => t.symbol).sort()).toEqual(["DONE", "WATCH"]);
  expect((await s.api.theses.list({ status: "closed" })).map((t) => [t.symbol, t.closeReason])).toEqual([["DONE", "expired"]]);
});

test("theses.get returns versions oldest first, reviews newest first, linked news, orders and lesson", async () => {
  const s = setup();
  const item = (id: number, symbol: string) => ({
    id, createdAt: at("14:35").toISOString(), headline: `${symbol} headline ${id}`, summary: "s", source: "benzinga", url: "https://x", symbols: [symbol],
    ingestedAt: at("14:36").toISOString(), runId: 1,
  });
  s.db.insert(news).values([item(11, "XYZ"), item(12, "XYZ"), item(13, "OTHER")]).run();
  const thesis = createThesis(s.db, { symbol: "XYZ", fields: { ...TEST_FIELDS, newsIds: [11] }, runId: 1, catalystPrice: 100, now: at("14:40") });
  markEntered(s.db, thesis.id, { price: 100, qty: 50, now: at("14:40") });
  reviseThesis(s.db, thesis.id, { targetPrice: 115, newsIds: [11, 12] }, 2, at("14:45"));
  const review = (runId: number, reason: string, when: Date) =>
    recordReview(s.db, {
      thesisId: thesis.id, runId, versionReviewed: 1, tier: "cheap", price: 101, verdict: "keep", action: "none", trimFraction: null,
      whatChanged: "nothing", reason, confidence: 0.7, resultingVersion: null, llmCallId: 7,
    }, when);
  review(2, "first", at("14:45"));
  review(3, "second", at("15:00"));
  const order = (n: number, role: "entry" | "stop") =>
    s.db.insert(orders).values({
      clientOrderId: `c${n}`, thesisId: thesis.id, runId: 1, symbol: "XYZ", side: role === "entry" ? "buy" : "sell", role,
      type: role === "entry" ? "limit" : "stop", qty: 50, status: "filled", submittedAt: at("14:40").toISOString(), filledQty: 50,
    }).run();
  order(1, "entry");
  order(2, "stop");
  s.db.insert(orders).values({
    clientOrderId: "other", thesisId: 99, runId: 1, symbol: "ZZZ", side: "buy", role: "entry", type: "limit", qty: 1, status: "new",
    submittedAt: at("14:40").toISOString(), filledQty: 0,
  }).run();
  closeThesis(s.db, thesis.id, "thesis_exit", { exitPrice: 104, now: at("15:10") });
  insertLesson(s.db, {
    thesisId: thesis.id, symbol: "XYZ", createdAt: at("21:10").toISOString(), outcome: "win", returnPct: 4, vsSpyPct: 3, holdingDays: 0.02,
    expected: "e", happened: "h", lesson: "l",
  });

  const result = await s.api.theses.get({ id: thesis.id });
  expect(result.thesis).toMatchObject({ id: thesis.id, symbol: "XYZ", status: "closed", currentVersion: 2 });
  expect(result.versions.map((v) => [v.version, v.targetPrice])).toEqual([[1, 112], [2, 115]]);
  expect(result.reviews.map((r) => [r.reason, r.ts, r.llmCallId])).toEqual([
    ["second", at("15:00").toISOString(), 7],
    ["first", at("14:45").toISOString(), 7],
  ]);
  expect(result.news.map((n) => n.id)).toEqual([11, 12]);
  expect(result.orders.map((o) => o.clientOrderId)).toEqual(["c1", "c2"]);
  expect(result.lesson).toMatchObject({ outcome: "win", lesson: "l" });

  const bare = createThesis(s.db, { symbol: "NEW", fields: TEST_FIELDS, runId: 1, catalystPrice: 100, now: at("14:40") });
  expect(await s.api.theses.get({ id: bare.id })).toMatchObject({ reviews: [], news: [], orders: [], lesson: null });
  await expectCode(s.api.theses.get({ id: 999 }), "NOT_FOUND");
});

test("runs.list paginates newest first with a cursor", async () => {
  const s = setup();
  for (let n = 1; n <= 5; n++) s.run(n);
  const first = await s.api.runs.list({ limit: 2 });
  expect(first.items.map((r) => r.id)).toEqual([5, 4]);
  expect(first.nextCursor).toBe(4);
  const second = await s.api.runs.list({ limit: 2, cursor: first.nextCursor! });
  expect(second.items.map((r) => r.id)).toEqual([3, 2]);
  const last = await s.api.runs.list({ limit: 2, cursor: second.nextCursor! });
  expect(last.items.map((r) => r.id)).toEqual([1]);
  expect(last.nextCursor).toBeNull();
  expect((await s.api.runs.list({ limit: 5 })).nextCursor).toBeNull();
});

test("runs.get returns events in seq order", async () => {
  const s = setup();
  const runId = s.run(1);
  const other = s.run(2);
  const log = createEventLog(s.db, runId, { now: () => NOW });
  createEventLog(s.db, other, { now: () => NOW }).emit({ type: "other.run", message: "not mine" });
  log.emit({ type: "run.started", message: "a" });
  log.emit({ type: "thesis.reviewed", message: "b", symbol: "XYZ" });
  log.emit({ type: "run.finished", message: "c" });
  const callId = s.call({ runId });
  s.call({ runId: other });

  const result = await s.api.runs.get({ id: runId });
  expect(result.run).toMatchObject({ id: runId, kind: "tick", status: "ok", summary: { reviews: 1 } });
  expect(result.events.map((e) => [e.seq, e.type])).toEqual([[0, "run.started"], [1, "thesis.reviewed"], [2, "run.finished"]]);
  expect(result.llmCalls).toEqual([
    {
      id: callId, ts: NOW.toISOString(), purpose: "thesis.review", tier: "strong", model: "claude-opus-5-5", symbol: "XYZ", thesisId: 1, ok: true,
      latencyMs: 900, costUsd: 0.05,
    },
  ]);
  await expectCode(s.api.runs.get({ id: 999 }), "NOT_FOUND");
});

test("log.events filters by type, symbol and date range", async () => {
  const s = setup();
  const emit = (ts: Date, type: string, symbol: string | null, level: "info" | "warn" = "info") =>
    s.db.insert(events).values({ runId: 1, ts: ts.toISOString(), seq: 0, type, level, symbol, message: type }).run();
  emit(at("15:00", "2026-12-05"), "order.submitted", "XYZ");
  emit(at("15:00", "2026-12-06"), "order.submitted", "ABC");
  emit(at("15:00", "2026-12-07"), "order.filled", "XYZ");
  emit(at("15:00", "2026-12-08"), "order.submitted", "XYZ", "warn");
  const ids = async (input: Parameters<typeof s.api.log.events>[0]) => (await s.api.log.events(input)).items.map((e) => e.id);

  expect(await ids({ limit: 10 })).toEqual([4, 3, 2, 1]);
  expect(await ids({ limit: 10, type: "order.submitted" })).toEqual([4, 2, 1]);
  expect(await ids({ limit: 10, symbol: "xyz" })).toEqual([4, 3, 1]);
  expect(await ids({ limit: 10, level: "warn" })).toEqual([4]);
  expect(await ids({ limit: 10, from: "2026-12-06T00:00:00.000Z", to: "2026-12-07T23:59:59.999Z" })).toEqual([3, 2]);
  expect(await ids({ limit: 10, type: "order.submitted", symbol: "XYZ", from: "2026-12-06T00:00:00.000Z" })).toEqual([4]);

  const page = await s.api.log.events({ limit: 3 });
  expect(page.nextCursor).toBe(2);
  expect(await ids({ limit: 3, cursor: page.nextCursor! })).toEqual([1]);
  expect(await s.api.log.eventTypes()).toEqual(["order.filled", "order.submitted"]);
});

test("log.llmCall returns the full row", async () => {
  const s = setup();
  const id = s.call();
  expect(await s.api.log.llmCall({ id })).toMatchObject({ id, systemPrompt: "SYSTEM", userPrompt: "USER", rawResponse: "RAW", parsed: { a: 1 } });
  await expectCode(s.api.log.llmCall({ id: 999 }), "NOT_FOUND");
});

test("log.llmTotals sums tokens and cost per provider and model", async () => {
  const s = setup();
  s.call();
  s.call({ inputTokens: 500, outputTokens: 50, costUsd: 0.02 });
  s.call({ ok: false, error: "timeout: slow", inputTokens: null, outputTokens: null, costUsd: null });
  s.call({ model: "claude-haiku-5-5", tier: "cheap", inputTokens: 200, outputTokens: 20, costUsd: 0.001 });
  s.call({ provider: "openrouter", model: "x/y", inputTokens: 10, outputTokens: 1, costUsd: 0.0001, ts: "2026-11-01T00:00:00.000Z" });

  expect(await s.api.log.llmTotals({})).toEqual([
    { provider: "claude-sdk", model: "claude-haiku-5-5", calls: 1, failures: 0, inputTokens: 200, outputTokens: 20, costUsd: 0.001 },
    { provider: "claude-sdk", model: "claude-opus-5-5", calls: 3, failures: 1, inputTokens: 1500, outputTokens: 150, costUsd: 0.07 },
    { provider: "openrouter", model: "x/y", calls: 1, failures: 0, inputTokens: 10, outputTokens: 1, costUsd: 0.0001 },
  ]);
  expect((await s.api.log.llmTotals({ from: "2026-12-01T00:00:00.000Z" })).map((t) => t.provider)).toEqual(["claude-sdk", "claude-sdk"]);
  expect((await s.api.log.llmTotals({ to: "2026-12-01T00:00:00.000Z" })).map((t) => t.model)).toEqual(["x/y"]);
});

test("config.get contains no secret", async () => {
  const secrets = {
    APCA_API_KEY_ID: "secret-key-id", APCA_API_SECRET_KEY: "secret-alpaca", OPENROUTER_API_KEY: "secret-openrouter",
    CLAUDE_CODE_OAUTH_TOKEN: "secret-oauth", GOTIFY_APP_TOKEN: "secret-gotify", DASHBOARD_PASSWORD: "secret-password",
  };
  const s = setup({
    ...secrets, LLM_FALLBACK_PROVIDER: "openrouter", OPENROUTER_MODEL_CHEAP: "a/cheap", OPENROUTER_MODEL_STRONG: "a/strong",
    GOTIFY_SERVER_URL: "https://gotify.example",
  });
  const result = await s.api.config.get();
  const text = JSON.stringify(result);
  for (const value of Object.values(secrets)) expect(text).not.toContain(value);
  expect(result).toMatchObject({
    alpaca: { baseUrl: "https://paper-api.alpaca.markets" }, dryRun: true, loopIntervalMinutes: 15,
    llm: { provider: "claude-sdk", fallbackProvider: "openrouter", models: { openrouter: { cheap: "a/cheap", strong: "a/strong" } } },
    discovery: { maxWatching: 15 },
    gotify: { url: "https://gotify.example", configured: true }, dashboardPasswordSet: true,
  });
});

test("config.risk shows the limits in force, the code defaults, what was saved and the allowed ranges", async () => {
  const s = setup();
  expect(await s.api.config.risk()).toEqual({ values: RISK_DEFAULTS, defaults: RISK_DEFAULTS, overrides: {}, limits: RISK_LIMITS });
  await s.api.config.setRisk({ overrides: { maxOpenPositions: 12 } });
  expect(await s.api.config.risk()).toMatchObject({ values: { ...RISK_DEFAULTS, maxOpenPositions: 12 }, overrides: { maxOpenPositions: 12 } });
});

test("config.setRisk saves the overrides, logs what changed, and the next read sees them", async () => {
  const s = setup();
  await s.api.config.setRisk({ overrides: { maxOpenPositions: 12, maxAdds: 3 } });
  const result = await s.api.config.setRisk({ overrides: { maxAdds: 2 } });
  expect(result).toEqual({ values: { ...RISK_DEFAULTS, maxAdds: 2 }, overrides: { maxAdds: 2 } });
  expect(getRisk(s.db)).toEqual({ ...RISK_DEFAULTS, maxAdds: 2 });
  const changes = eventsOf(s.db).filter((e) => e.type === "settings.changed").map((e) => e.data);
  expect(changes).toEqual([
    { key: "risk", changes: { maxOpenPositions: { from: 8, to: 12 }, maxAdds: { from: 1, to: 3 } } },
    { key: "risk", changes: { maxOpenPositions: { from: 12, to: 8 }, maxAdds: { from: 3, to: 2 } } },
  ]);
});

test("config.setRisk refuses invalid limits with BAD_REQUEST and keeps the old ones", async () => {
  const s = setup();
  await s.api.config.setRisk({ overrides: { maxAdds: 2 } });
  await expectCode(s.api.config.setRisk({ overrides: { maxPositionPct: 5 } }), "BAD_REQUEST");
  await expectCode(s.api.config.setRisk({ overrides: { minStopPct: 0.3, maxStopPct: 0.2 } }), "BAD_REQUEST");
  expect(getRisk(s.db)).toEqual({ ...RISK_DEFAULTS, maxAdds: 2 });
  expect(eventsOf(s.db).filter((e) => e.type === "settings.changed")).toHaveLength(1);
});

test("config.setRisk with no change logs nothing", async () => {
  const s = setup();
  await s.api.config.setRisk({ overrides: {} });
  expect(eventsOf(s.db).filter((e) => e.type === "settings.changed")).toHaveLength(0);
});

test("a second account has its own switch, limits, log and portfolio, and shows no keys", async () => {
  const make = (mode: "on" | "dry-run") => {
    const fake = createFakeAlpaca();
    return createMirror(
      { id: "live", mode, allocationUsd: 2000, alpaca: { keyId: "KEY-2", secretKey: "SECRET-2", baseUrl: "https://api.alpaca.markets" } },
      { db: openDb(":memory:"), raw: fake.trading, alerts: { send: async () => {} }, now: () => NOW }
    );
  };
  const mirror = make("on");
  const s = setup({}, { mirrors: [mirror] });
  const status = await s.api.status.get();
  expect(status.mirrors).toEqual([{ id: "live", mode: "on", realMoney: true, allocationUsd: 2000, tradingEnabled: false, failing: false }]);
  expect(JSON.stringify([status, await s.api.config.get()])).not.toMatch(/KEY-2|SECRET-2/);

  await s.api.status.setTradingEnabled({ account: "live", enabled: true });
  expect(getSetting(mirror.db, "trading_enabled")).toBe("true");
  expect(getSetting(s.db, "trading_enabled")).toBeNull();
  await s.api.config.setRisk({ account: "live", overrides: { maxOpenPositions: 2 } });
  expect((await s.api.config.risk({ account: "live" })).values.maxOpenPositions).toBe(2);
  expect((await s.api.config.risk()).values).toEqual(RISK_DEFAULTS);
  expect((await s.api.log.events({ account: "live", limit: 10 })).items.map((e) => e.type)).toEqual(["settings.changed", "settings.changed"]);
  expect((await s.api.portfolio.overview({ account: "live" })).account!.equity).toBe(2000);
  await expectCode(s.api.portfolio.overview({ account: "nope" }), "NOT_FOUND");

  const dry = setup({}, { mirrors: [make("dry-run")] });
  await expectCode(dry.api.status.setTradingEnabled({ account: "live", enabled: true }), "BAD_REQUEST");
});
