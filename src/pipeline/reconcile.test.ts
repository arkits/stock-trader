import { expect, test } from "bun:test";
import type { TradeGate } from "../execution/executor";
import { OPEN, execSetup } from "../execution/testing";
import { orders } from "../db/schema";
import { getOpenThesisBySymbol, listTheses, reviseThesis } from "../thesis/store";
import { reconcile } from "./reconcile";

const buy = (qty: number) => ({ ok: true as const, side: "buy" as const, qty, limitPrice: 100.2 });
const later = "2026-12-08T15:15:00.000Z";

test("a filled stop closes the thesis as stop at the fill price", async () => {
  const s = execSetup();
  const thesis = await s.enter(50);
  const stop = s.openStops()[0]!;
  Object.assign(stop, { status: "filled", filledQty: 50, filledAvgPrice: 95.8, filledAt: "2026-12-08T15:07:00.000Z" });
  s.fake.state.positions = [];
  s.alerts.length = 0;
  s.clock.t = new Date(later);
  await reconcile(s.deps, 6, OPEN);
  expect(s.thesis(thesis.id)).toMatchObject({ status: "closed", closeReason: "stop", exitPrice: 95.8, qty: 0, closedAt: stop.filledAt });
  expect(s.rows().find((r) => r.role === "stop")).toMatchObject({ status: "filled", filledQty: 50, filledAvgPrice: 95.8 });
  expect(s.alerts.map((a) => a.title)).toEqual(["Stopped out: sold 50 XYZ @ 95.80"]);
  expect(s.submitted.length).toBe(2);
});

test("a vanished position with no stop fill closes the thesis as manual", async () => {
  const s = execSetup();
  const thesis = await s.enter(50);
  s.fake.state.positions = [];
  s.openStops()[0]!.status = "canceled";
  await reconcile(s.deps, 6, OPEN);
  expect(s.thesis(thesis.id)).toMatchObject({ status: "closed", closeReason: "manual", exitPrice: null });
  expect(s.types()).toContain("thesis.closed");
});

/** Puts an entry the executor cancelled back to open, as if the process had stopped while waiting for the fill. */
function leaveOpen(s: ReturnType<typeof execSetup>, thesisId: number) {
  s.brokerOrder(`r5-t${thesisId}-entry`).status = "accepted";
  s.db.update(orders).set({ status: "accepted" }).run();
  s.cancelled.length = 0;
}

test("an unfilled entry from an earlier run is cancelled and the thesis stays watching", async () => {
  const s = execSetup();
  s.fake.state.fillMode = "none";
  const thesis = s.watch();
  await s.run(5, thesis, s.intent(thesis, "enter"), buy(50));
  leaveOpen(s, thesis.id); // the run died before it could cancel
  await reconcile(s.deps, 5, OPEN); // same run: the order is this run's own and is left alone
  expect(s.cancelled).toEqual([]);
  await reconcile(s.deps, 6, OPEN);
  expect(s.brokerOrder(`r5-t${thesis.id}-entry`).status).toBe("canceled");
  expect(s.rows()).toMatchObject([{ role: "entry", status: "canceled", filledQty: 0 }]);
  expect(s.thesis(thesis.id).status).toBe("watching");
  expect(s.types()).toContain("order.cancelled_unfilled");
});

test("the unfilled remainder of a partial entry is cancelled; the stop still covers the held shares", async () => {
  const s = execSetup();
  s.fake.state.fillMode = { partial: 20 };
  const thesis = s.watch();
  await s.run(5, thesis, s.intent(thesis, "enter"), buy(50));
  expect(s.brokerOrder(`r5-t${thesis.id}-entry`).status).toBe("canceled"); // already in the run that sent it
  await reconcile(s.deps, 6, OPEN);
  expect(s.brokerOrder(`r5-t${thesis.id}-entry`).status).toBe("canceled");
  expect(s.rows()[0]).toMatchObject({ role: "entry", status: "canceled", filledQty: 20 });
  expect(s.thesis(thesis.id)).toMatchObject({ status: "active", qty: 20 });
  expect(s.openStops().map((o) => o.qty)).toEqual([20]);
  expect(s.submitted.filter((r) => r.type === "stop").length).toBe(1);
});

test("an entry that filled after its run ended makes the thesis active", async () => {
  const s = execSetup();
  s.fake.state.fillMode = "none";
  const thesis = s.watch();
  await s.run(5, thesis, s.intent(thesis, "enter"), buy(50));
  leaveOpen(s, thesis.id); // the run died before it could cancel
  Object.assign(s.brokerOrder(`r5-t${thesis.id}-entry`), { status: "filled", filledQty: 50, filledAvgPrice: 100.1, filledAt: "2026-12-08T15:03:00.000Z" });
  s.fake.state.positions = [{ symbol: "XYZ", qty: 50, avgEntryPrice: 100.1, marketValue: 5005, currentPrice: 100.1, unrealizedPlPct: 0 }];
  s.clock.t = new Date(later);
  await reconcile(s.deps, 6, OPEN);
  expect(s.thesis(thesis.id)).toMatchObject({ status: "active", qty: 50, entryPrice: 100.1, entryStopPrice: 96 });
  expect(s.cancelled).toEqual([]);
  expect(s.openStops().map((o) => [o.qty, o.stopPrice])).toEqual([[50, 96]]);
  expect(s.rows()[0]).toMatchObject({ status: "filled", filledQty: 50, filledAvgPrice: 100.1 });
});

test("a 2-share position with no thesis is adopted as an active thesis with a stop 8% below price", async () => {
  const s = execSetup();
  s.fake.state.positions = [{ symbol: "AAPL", qty: 2, avgEntryPrice: 264.435, marketValue: 696.2, currentPrice: 348.1, unrealizedPlPct: 31.6 }];
  await reconcile(s.deps, 6, OPEN);
  const thesis = getOpenThesisBySymbol(s.db, "AAPL")!;
  expect(thesis).toMatchObject({
    status: "active", qty: 2, entryPrice: 348.1, entryStopPrice: 320.25, catalystPrice: 348.1,
    current: {
      catalyst: "inherited position", rationale: "Position existed before the bot managed it.", horizon: "weeks", reviewBy: "2026-12-15",
      entryMaxPrice: 348.1, targetPrice: 382.91, stopPrice: 320.25, confidence: 0.5, newsIds: [],
    },
  });
  expect(s.openStops("AAPL").map((o) => [o.qty, o.stopPrice])).toEqual([[2, 320.25]]);
  expect(s.types()).toContain("thesis.adopted");
  // The next run sees the thesis and does not adopt again.
  await reconcile(s.deps, 7, OPEN);
  expect(listTheses(s.db).length).toBe(1);
  expect(s.submitted.length).toBe(1);
});

test("a 0.14-share position is logged as dust and not adopted", async () => {
  const s = execSetup();
  s.fake.state.positions = [{ symbol: "NET", qty: 0.1427, avgEntryPrice: 100, marketValue: 28, currentPrice: 199, unrealizedPlPct: 99 }];
  await reconcile(s.deps, 6, OPEN);
  await reconcile(s.deps, 7, OPEN);
  expect(listTheses(s.db)).toEqual([]);
  expect(s.submitted).toEqual([]);
  expect(s.events().filter((e) => e.type === "reconcile.dust").map((e) => e.symbol)).toEqual(["NET"]);
});

test("a fractional position is adopted for its whole shares only", async () => {
  const s = execSetup();
  s.fake.state.positions = [{ symbol: "MSFT", qty: 2.6, avgEntryPrice: 400, marketValue: 1300, currentPrice: 500, unrealizedPlPct: 25 }];
  await reconcile(s.deps, 6, OPEN);
  expect(getOpenThesisBySymbol(s.db, "MSFT")!.qty).toBe(2);
  expect(s.openStops("MSFT").map((o) => o.qty)).toEqual([2]);
});

test("a position that changed size outside the bot updates the thesis and its stop", async () => {
  const s = execSetup();
  const thesis = await s.enter(50);
  const stop = s.openStops()[0]!;
  stop.status = "canceled"; // the owner cancelled the stop and sold 20 shares by hand
  s.fake.state.positions[0]!.qty = 30;
  await reconcile(s.deps, 6, OPEN);
  expect(s.thesis(thesis.id)).toMatchObject({ status: "active", qty: 30 });
  expect(s.openStops().map((o) => o.qty)).toEqual([30]);
  expect(s.types()).toContain("reconcile.qty_adjusted");
});

test("reconcile restores a stop that went missing and replaces one that no longer matches", async () => {
  const s = execSetup();
  const thesis = await s.enter(50);
  reviseThesis(s.db, thesis.id, { stopPrice: 97.5 }, 6, s.clock.t);
  await reconcile(s.deps, 6, OPEN);
  expect(s.openStops().map((o) => [o.qty, o.stopPrice])).toEqual([[50, 97.5]]);
  expect(s.rows().filter((r) => r.role === "stop").map((r) => r.status)).toEqual(["canceled", "accepted"]);
});

test("under dry_run or the kill switch reconcile still tracks positions but places no stop", async () => {
  for (const reason of ["dry_run", "kill_switch"] as const) {
    const s = execSetup();
    s.fake.state.positions = [{ symbol: "AAPL", qty: 2, avgEntryPrice: 264, marketValue: 696, currentPrice: 348, unrealizedPlPct: 31 }];
    const gate: TradeGate = { allowed: false, reason };
    await reconcile(s.deps, 6, gate);
    expect(getOpenThesisBySymbol(s.db, "AAPL")!.status).toBe("active");
    expect(s.submitted).toEqual([]);
  }
});

test("an open buy the bot sent but has no record of is cancelled; other open buys are left alone", async () => {
  const s = execSetup();
  const thesis = s.watch();
  s.fake.state.fillMode = "none";
  const orphan = await s.fake.trading.submitOrder({ clientOrderId: `r4-t${thesis.id}-entry`, symbol: "XYZ", side: "buy", type: "limit", qty: 50, limitPrice: 100.2, timeInForce: "day" });
  const manual = await s.fake.trading.submitOrder({ clientOrderId: "placed-by-hand", symbol: "ABC", side: "buy", type: "limit", qty: 5, limitPrice: 10, timeInForce: "day" });
  await reconcile(s.deps, 6, OPEN);
  expect(s.fake.state.orders.find((o) => o.id === orphan.id)!.status).toBe("canceled");
  expect(s.fake.state.orders.find((o) => o.id === manual.id)!.status).toBe("accepted");
  expect(s.events().filter((e) => e.type === "reconcile.orphan_order").map((e) => [e.level, e.symbol])).toEqual([["warn", "XYZ"]]);
  expect(s.thesis(thesis.id).status).toBe("watching");
});

test("a short position is reported as an error and alerted once a day, never adopted", async () => {
  const s = execSetup();
  s.fake.state.positions = [{ symbol: "XYZ", qty: -50, avgEntryPrice: 100, marketValue: -5000, currentPrice: 100, unrealizedPlPct: 0 }];
  await reconcile(s.deps, 6, OPEN);
  await reconcile(s.deps, 7, OPEN);
  expect(listTheses(s.db)).toEqual([]);
  expect(s.events().filter((e) => e.type === "reconcile.short_position").map((e) => [e.level, e.symbol])).toEqual([["error", "XYZ"], ["error", "XYZ"]]);
  expect(s.alerts.map((a) => [a.title, a.priority])).toEqual([["Short position in XYZ", 9]]);
  expect(s.types()).not.toContain("reconcile.dust");
  expect(s.submitted).toEqual([]);
});

test("an adopted position is measured from the price at adoption, not from what was paid before the bot", async () => {
  const s = execSetup();
  s.fake.state.positions = [{ symbol: "AAPL", qty: 2, avgEntryPrice: 264.435, marketValue: 696.2, currentPrice: 348.1, unrealizedPlPct: 31.6 }];
  await reconcile(s.deps, 6, OPEN);
  expect(getOpenThesisBySymbol(s.db, "AAPL")!.entryPrice).toBe(348.1);
  expect(s.events().find((e) => e.type === "thesis.adopted")!.data).toMatchObject({ avgEntryPrice: 264.435, price: 348.1 });
});

test("a position under a dollar gets a stop priced to the broker's four decimals, never 0.00", async () => {
  const s = execSetup();
  s.fake.state.positions = [
    { symbol: "PENNY", qty: 1000, avgEntryPrice: 0.5, marketValue: 500, currentPrice: 0.5, unrealizedPlPct: 0 },
    { symbol: "TINY", qty: 5000, avgEntryPrice: 0.0123, marketValue: 61.5, currentPrice: 0.0123, unrealizedPlPct: 0 },
  ];
  await reconcile(s.deps, 6, OPEN);
  expect(getOpenThesisBySymbol(s.db, "PENNY")!.current).toMatchObject({ stopPrice: 0.46, targetPrice: 0.55 });
  expect(getOpenThesisBySymbol(s.db, "TINY")!.current).toMatchObject({ stopPrice: 0.0113, targetPrice: 0.0135 });
  expect(s.openStops("TINY").map((o) => o.stopPrice)).toEqual([0.0113]);
});

test("a stop that fills while reconcile is running closes the thesis as a stop-out, not manual", async () => {
  const s = execSetup();
  const thesis = await s.enter(50);
  const realPositions = s.deps.trading.getPositions;
  s.deps.trading.getPositions = async () => {
    // The stop fills after the order refresh in step 1, just before positions are read.
    Object.assign(s.openStops()[0]!, { status: "filled", filledQty: 50, filledAvgPrice: 95.8, filledAt: "2026-12-08T15:07:00.000Z" });
    s.fake.state.positions = [];
    return realPositions();
  };
  await reconcile(s.deps, 6, OPEN);
  expect(s.thesis(thesis.id)).toMatchObject({ status: "closed", closeReason: "stop", exitPrice: 95.8 });
});

test("in a dry run reconcile only reads the broker: a stale entry is left open and logged", async () => {
  const s = execSetup();
  s.fake.state.fillMode = "none";
  const thesis = s.watch();
  await s.run(5, thesis, s.intent(thesis, "enter"), buy(50));
  leaveOpen(s, thesis.id);
  await reconcile(s.deps, 6, { allowed: false, reason: "dry_run" });
  expect(s.cancelled).toEqual([]);
  expect(s.brokerOrder(`r5-t${thesis.id}-entry`).status).toBe("accepted");
  expect(s.types()).toContain("reconcile.cancel_skipped");
});
