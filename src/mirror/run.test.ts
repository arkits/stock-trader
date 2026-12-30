import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createFakeAlpaca } from "../alpaca/fake";
import { AlpacaError, type BrokerOrder, type Position } from "../alpaca/types";
import { createApp } from "../app";
import { LIVE_URL, type MirrorConfig } from "../config";
import { openDb } from "../db";
import { equitySnapshots, orders, theses } from "../db/schema";
import { getSetting, setSetting } from "../db/settings";
import type { Intent } from "../decider/types";
import { createFakeLlm } from "../llm/fake";
import { createRunHandler } from "../pipeline/run";
import { saveRiskOverrides } from "../risk/settings";
import type { Slot } from "../scheduler/schedule";
import { TEST_FIELDS, TEST_SESSION, dailyHistory, eventsOf, fakeSectors, testConfig } from "../testing";
import { closeThesis, createThesis, getThesis, reviseThesis } from "../thesis/store";
import { createMirror } from "./account";

/** A main and a following account with separate fake brokers. `plan` is what the model decides in the next run. */
function setup(o: { mode?: MirrorConfig["mode"]; enabled?: boolean; env?: Record<string, string>; allocationUsd?: number } = {}) {
  const now = { t: new Date("2026-12-08T15:00:05.000Z") };
  const init = () => ({
    assets: ["XYZ", "ABC", "SPY"].map((symbol) => ({ symbol, tradable: true, status: "active", exchange: "NASDAQ" })),
    dailyBars: { XYZ: dailyHistory(30), SPY: dailyHistory(60, 600) }, trades: { XYZ: 100, ABC: 100, SPY: 606 },
    clock: { isOpen: true, now: now.t.toISOString(), nextOpen: "2026-12-09T14:30:00.000Z", nextClose: TEST_SESSION.close },
    calendar: [TEST_SESSION],
  });
  const main = createFakeAlpaca(init());
  const live = createFakeAlpaca(init());
  const db = openDb(":memory:");
  const alerts: string[] = [];
  const send = { send: async (title: string) => void alerts.push(title) };
  const config: MirrorConfig = { id: "live", mode: o.mode ?? "on", allocationUsd: o.allocationUsd ?? 20_000, alpaca: { keyId: "k2", secretKey: "s2", baseUrl: LIVE_URL } };
  const mirror = createMirror(config, { db: openDb(":memory:"), raw: live.trading, alerts: send, now: () => now.t });
  if (o.enabled ?? true) setSetting(mirror.db, "trading_enabled", "true");
  const plan: { intents: Intent[] } = { intents: [] };
  const app = createApp(testConfig({ DRY_RUN: "false", ...o.env }), {
    db, trading: main.trading, marketData: main.marketData, news: main.news, llm: createFakeLlm(() => ({})), now: () => now.t, sleep: async () => {},
    alerts: send, sectors: fakeSectors(), mirrors: [mirror], deciderFor: () => ({ decide: async () => plan.intents.splice(0) }),
  });
  const handler = createRunHandler(app.deps);
  let id = 0;
  const run = (slot: Partial<Slot> = {}) => handler({ id: ++id, session: TEST_SESSION, slot: { kind: "tick", scheduledFor: now.t.toISOString(), canTrade: true, isLastTick: false, ...slot } });
  const thesis = (symbol = "XYZ") => createThesis(db, { symbol, fields: TEST_FIELDS, runId: 1, catalystPrice: 100, now: now.t });
  const intent = (thesisId: number, action: Intent["action"], over: Partial<Intent> = {}): Intent => ({ thesisId, symbol: "XYZ", action, trimFraction: null, reason: "because", source: "review", closeReason: null, ...over });
  const price = (p: number) => {
    for (const f of [main, live]) {
      f.state.trades.XYZ = p;
      for (const held of f.state.positions) if (held.symbol === "XYZ") Object.assign(held, { currentPrice: p, marketValue: held.qty * p });
    }
  };
  /** One run in which the model enters XYZ. */
  const enter = async () => {
    const t = thesis();
    plan.intents = [intent(t.id, "enter")];
    await run();
    return t.id;
  };
  return {
    db, main, live, mirror, app, alerts, plan, run, thesis, intent, price, enter, now,
    copy: (n: number) => getThesis(mirror.db, n), events: () => eventsOf(mirror.db), types: () => eventsOf(mirror.db).map((e) => e.type),
    sent: () => live.state.orders.map((x) => [x.side, x.type, x.qty, x.status]),
    stops: () => live.state.orders.filter((x) => x.type === "stop" && x.status === "accepted").map((x) => [x.qty, x.stopPrice]),
  };
}
const own = (symbol: string, qty: number): Position => ({ symbol, qty, avgEntryPrice: 50, currentPrice: 100, marketValue: qty * 100, unrealizedPlPct: 100 });

test("a filled entry is followed, sized from the allocation and not the whole account, with its own stop", async () => {
  const s = setup();
  const id = await s.enter();
  expect(getThesis(s.db, id)).toMatchObject({ status: "active", qty: 49 }); // 5% of 100,000
  expect(s.copy(id)).toMatchObject({ status: "active", qty: 9, entryPrice: 100, symbol: "XYZ" }); // 5% of 20,000
  expect(s.stops()).toEqual([[9, 96]]);
  const trading = await s.mirror.trading.getAccount();
  expect(trading).toMatchObject({ equity: 20_000, lastEquity: 20_000, cash: 19_100 });
});

test("nothing is sent while either lock is closed, or with DRY_RUN on", async () => {
  for (const o of [{ enabled: false }, { mode: "dry-run" as const }]) {
    const s = setup(o);
    const id = await s.enter();
    expect(getThesis(s.db, id)!.status).toBe("active");
    expect(s.live.state.orders).toEqual([]);
    expect(s.types()).toContain("order.blocked"); // it still shows what it would have done
  }
  const s = setup({ env: { DRY_RUN: "true" } });
  await s.enter();
  expect(s.live.state.orders).toEqual([]);
});

test("a held position is still left alone by a global dry run", async () => {
  const s = setup();
  const id = await s.enter();
  s.app.deps.config.dryRun = true;
  const before = s.live.state.orders.map((x) => ({ ...x }));
  closeThesis(s.db, id, "thesis_exit", { exitPrice: 100, now: s.now.t });
  await s.run();
  expect(s.live.state.orders).toEqual(before);
});

test("an entry that did not fill in the main account is not followed", async () => {
  const s = setup();
  s.main.state.fillMode = "none";
  await s.enter();
  expect(s.live.state.orders).toEqual([]);
});

test("positions the main account already held are not bought later", async () => {
  const s = setup({ enabled: false });
  await s.enter();
  setSetting(s.mirror.db, "trading_enabled", "true");
  await s.run();
  expect(s.live.state.orders).toEqual([]);
});

test("exit and trim are followed with this account's own share count", async () => {
  const s = setup();
  const id = await s.enter();
  s.plan.intents = [s.intent(id, "trim", { trimFraction: 0.5 })];
  await s.run();
  expect(s.copy(id)).toMatchObject({ status: "active", qty: 5 });
  expect(s.stops()).toEqual([[5, 96]]);
  s.plan.intents = [s.intent(id, "exit")];
  await s.run();
  expect(s.copy(id)).toMatchObject({ status: "closed", closeReason: "thesis_exit" });
  expect(s.live.state.positions).toEqual([]);
  expect(s.stops()).toEqual([]);
});

test("a swap is followed: the old position is sold here too and the new one bought", async () => {
  const s = setup();
  s.main.state.calendar.unshift({ date: "2026-12-07", open: "2026-12-07T14:30:00.000Z", close: "2026-12-07T21:00:00.000Z" });
  const old = await s.enter();
  s.db.update(theses).set({ enteredAt: "2026-12-07T15:00:00.000Z" }).where(eq(theses.id, old)).run();
  saveRiskOverrides(s.db, { maxOpenPositions: 1, swapMinHoldDays: 1 });
  const next = createThesis(s.db, { symbol: "ABC", fields: { ...TEST_FIELDS, confidence: 0.9 }, runId: 2, catalystPrice: 100, now: s.now.t });
  s.plan.intents = [s.intent(next.id, "enter", { symbol: "ABC", swapFor: "XYZ" })];
  await s.run();
  expect(getThesis(s.db, old)).toMatchObject({ status: "closed", closeReason: "swapped" });
  expect(s.copy(old)).toMatchObject({ status: "closed", closeReason: "swapped" });
  expect(s.copy(next.id)).toMatchObject({ status: "active", symbol: "ABC" });
  expect(s.live.state.positions.map((p) => p.symbol)).toEqual(["ABC"]);
});

test("an exit missed during an outage is made up on the next run; the main run is unaffected and one alert goes out", async () => {
  const s = setup();
  const id = await s.enter();
  const down = () => (s.live.state.failNext.getAccount = new AlpacaError(503, "down"));
  s.plan.intents = [s.intent(id, "exit")];
  down();
  const outcome = await s.run();
  expect(outcome.status).toBe("ok");
  expect(getThesis(s.db, id)!.status).toBe("closed");
  expect(s.copy(id)!.status).toBe("active");
  down();
  await s.run();
  expect(s.alerts.filter((a) => a.startsWith("[live] Account run failed"))).toHaveLength(1);
  await s.run();
  expect(s.copy(id)).toMatchObject({ status: "closed", closeReason: "thesis_exit" });
  expect(getSetting(s.mirror.db, "failing")).toBe("false");
});

test("a raised stop is carried over once, not as a new version every run", async () => {
  const s = setup();
  const id = await s.enter();
  reviseThesis(s.db, id, { stopPrice: 98 }, 2, s.now.t);
  await s.run();
  expect(s.stops()).toEqual([[9, 98]]);
  const version = s.copy(id)!.currentVersion;
  await s.run();
  expect(s.copy(id)!.currentVersion).toBe(version);
});

test("the owner's own stocks, orders and cash are never touched, adopted or counted", async () => {
  const s = setup();
  const mine: BrokerOrder = {
    id: "mine", clientOrderId: "my-own-order", symbol: "ABC", side: "sell", type: "stop", qty: 30, limitPrice: null, stopPrice: 80, status: "accepted",
    filledQty: 0, filledAvgPrice: null, submittedAt: s.now.t.toISOString(), filledAt: null,
  };
  s.live.state.positions = [own("ABC", 30)];
  s.live.state.orders = [mine];
  await s.enter();
  await s.run();
  expect(s.live.state.positions.find((p) => p.symbol === "ABC")!.qty).toBe(30);
  expect(s.live.state.orders.find((x) => x.id === "mine")!.status).toBe("accepted");
  expect(s.types()).not.toContain("thesis.adopted");
  expect((await s.mirror.trading.getPositions()).map((p) => p.symbol)).toEqual(["XYZ"]);
  expect((await s.mirror.trading.getAccount()).equity).toBe(20_000);
});

test("a symbol the owner already holds is skipped", async () => {
  const s = setup();
  s.live.state.positions = [own("XYZ", 3)];
  await s.enter();
  expect(s.live.state.orders).toEqual([]);
  expect(s.events().find((e) => e.type === "mirror.skipped")!.message).toContain("already holds XYZ");
});

test("shares the owner buys of a stock the bot holds stay the owner's when the bot exits", async () => {
  const s = setup();
  const id = await s.enter();
  s.live.state.positions[0]!.qty += 7;
  s.plan.intents = [s.intent(id, "exit")];
  await s.run();
  expect(s.live.state.positions.map((p) => [p.symbol, p.qty])).toEqual([["XYZ", 7]]);
});

test("a paper position that vanished by hand does not sell the real one; the owner is told", async () => {
  const s = setup();
  const id = await s.enter();
  s.main.state.positions = [];
  for (const x of s.main.state.orders) if (x.status === "accepted") x.status = "canceled";
  await s.run();
  expect(getThesis(s.db, id)).toMatchObject({ status: "closed", closeReason: "manual" });
  expect(s.copy(id)).toMatchObject({ status: "active", qty: 9 });
  expect(s.stops()).toEqual([[9, 96]]);
  expect(s.alerts).toContain("[live] XYZ is on its own");
});

test("a replaced main database whose ids start over does not steer or sell an unrelated position", async () => {
  const s = setup();
  const id = await s.enter();
  s.db.$client.run("update theses set created_at = '2027-01-01T00:00:00.000Z', status = 'closed', close_reason = 'stop', qty = 0");
  s.main.state.positions = [];
  await s.run();
  expect(s.copy(id)).toMatchObject({ status: "active", qty: 9 });
});

test("the daily loss limit follows the allocation and blocks buys but not exits", async () => {
  const s = setup();
  saveRiskOverrides(s.mirror.db, { maxPositionPct: 0.5, riskPerTradePct: 0.05 });
  const id = await s.enter();
  const qty = s.copy(id)!.qty;
  expect(qty).toBe(99);
  s.price(95.9); // the paper broker's stop never fires by itself in this fake; 99 × 4.1 = 405.9, just over 2% of 20,000
  await s.run();
  expect(s.types()).toContain("risk.daily_loss_limit");
  expect((await s.mirror.trading.getAccount()).equity).toBeCloseTo(19_594.1);
  s.plan.intents = [s.intent(id, "exit")];
  await s.run();
  expect(s.copy(id)!.status).toBe("closed");
  expect((await s.mirror.trading.getAccount())).toMatchObject({ equity: 19_594.1, cash: 19_594.1 });
});

test("an entry the broker took but the bot never stored is found again and protected", async () => {
  const s = setup();
  const id = await s.enter();
  // As if the process had died right after the broker accepted the entry.
  s.mirror.db.delete(orders).run();
  s.mirror.db.$client.run("update theses set status = 'watching', qty = 0, entry_price = null, entry_stop_price = null");
  s.live.state.orders = s.live.state.orders.filter((x) => x.type !== "stop");
  await s.run();
  expect(s.copy(id)).toMatchObject({ status: "active", qty: 9, entryPrice: 100 });
  expect(s.stops()).toEqual([[9, 96]]);
});

test("cash never exceeds what the account can buy without borrowing", async () => {
  const s = setup();
  s.live.state.account.nonMarginBuyingPower = 250;
  const id = await s.enter();
  expect(s.copy(id)!.qty).toBe(2);
});

test("shares the owner sold by hand count as neither a gain nor a loss", async () => {
  const s = setup();
  const id = await s.enter();
  s.live.state.positions = [];
  await s.run();
  expect(s.copy(id)).toMatchObject({ status: "closed", closeReason: "manual" });
  expect((await s.mirror.trading.getAccount()).equity).toBe(20_000);
  expect(s.mirror.db.select().from(equitySnapshots).all()).toHaveLength(2);
});

test("the owner's own stop on a stock the bot also holds survives the bot's stop changes and exit", async () => {
  const s = setup();
  const id = await s.enter();
  s.live.state.positions[0]!.qty += 7;
  s.live.state.orders.push({
    id: "mine", clientOrderId: "my-own-order", symbol: "XYZ", side: "sell", type: "stop", qty: 7, limitPrice: null, stopPrice: 80, status: "accepted",
    filledQty: 0, filledAvgPrice: null, submittedAt: s.now.t.toISOString(), filledAt: null,
  });
  reviseThesis(s.db, id, { stopPrice: 98 }, 2, s.now.t);
  await s.run();
  expect(s.stops().sort()).toEqual([[7, 80], [9, 98]]);
  s.plan.intents = [s.intent(id, "exit")];
  await s.run();
  expect(s.stops()).toEqual([[7, 80]]);
  expect(s.live.state.positions.map((p) => p.qty)).toEqual([7]);
});

test("a follower daily halt blocks it alone even after equity recovers", async () => {
  const s = setup();
  saveRiskOverrides(s.mirror.db, { dailyLossLimitPct: 0.001 });
  await s.enter();
  s.price(97);
  await s.run();
  expect(getSetting(s.mirror.db, "loss_halted_on")).toBe(TEST_SESSION.date);
  expect(getSetting(s.db, "loss_halted_on")).toBeNull();
  s.price(100);
  const abc = s.thesis("ABC");
  s.plan.intents = [s.intent(abc.id, "enter", { symbol: "ABC" })];
  await s.run();
  expect(getThesis(s.db, abc.id)?.status).toBe("active");
  expect(s.events().some((e) => e.symbol === "ABC" && e.type === "risk.rejected" && e.message.includes("daily_loss_limit"))).toBe(true);
  expect(s.live.state.positions.map((p) => p.symbol)).toEqual(["XYZ"]);
});
