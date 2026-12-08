import { expect, test } from "bun:test";
import { AlpacaError } from "../alpaca/types";
import { reviseThesis } from "../thesis/store";
import { clientOrderId, ensureStops } from "./executor";
import { OPEN, execSetup } from "./testing";

const buy = (qty: number) => ({ ok: true as const, side: "buy" as const, qty, limitPrice: 100.2 });
const sell = (qty: number, isFullExit: boolean) => ({ ok: true as const, side: "sell" as const, qty, isFullExit });

test("clientOrderId", () => {
  expect(clientOrderId(5, 9, "entry")).toBe("r5-t9-entry");
  expect(clientOrderId(5, 9, "stop", 2)).toBe("r5-t9-stop-2");
});

test("enter, full fill: thesis active with filled qty and price, orders row filled, a GTC stop exists for the same qty at the thesis stop", async () => {
  const s = execSetup();
  const thesis = s.watch();
  const result = await s.run(5, thesis, s.intent(thesis, "enter"), buy(50));
  expect(result).toEqual({ submitted: true, filledQty: 50 });
  expect(s.thesis(thesis.id)).toMatchObject({
    status: "active", qty: 50, entryPrice: 100, entryStopPrice: 96, enteredAt: "2026-12-08T15:00:00.000Z",
  });
  expect(s.submitted).toEqual([
    { clientOrderId: `r5-t${thesis.id}-entry`, symbol: "XYZ", side: "buy", type: "limit", qty: 50, limitPrice: 100.2, timeInForce: "day" },
    { clientOrderId: `r5-t${thesis.id}-stop-0`, symbol: "XYZ", side: "sell", type: "stop", qty: 50, stopPrice: 96, timeInForce: "gtc" },
  ]);
  expect(s.rows()).toMatchObject([
    {
      clientOrderId: `r5-t${thesis.id}-entry`, alpacaOrderId: "fake-1", thesisId: thesis.id, runId: 5, symbol: "XYZ", side: "buy",
      role: "entry", type: "limit", qty: 50, limitPrice: 100.2, status: "filled", filledQty: 50, filledAvgPrice: 100,
      submittedAt: "2026-12-08T15:00:00.000Z", filledAt: "2026-12-08T15:00:00.000Z",
    },
    { role: "stop", side: "sell", type: "stop", qty: 50, stopPrice: 96, status: "accepted", filledQty: 0, runId: 5 },
  ]);
  expect(s.openStops().map((o) => [o.qty, o.stopPrice])).toEqual([[50, 96]]);
  expect(s.types()).toEqual(["order.submitted", "order.filled", "thesis.entered", "order.submitted"]);
});

test("enter, partial fill of 20 of 50: thesis qty 20, stop qty 20", async () => {
  const s = execSetup();
  s.fake.state.fillMode = { partial: 20 };
  const thesis = s.watch();
  expect(await s.run(5, thesis, s.intent(thesis, "enter"), buy(50))).toEqual({ submitted: true, filledQty: 20 });
  expect(s.thesis(thesis.id)).toMatchObject({ status: "active", qty: 20 });
  expect(s.rows()[0]).toMatchObject({ role: "entry", status: "partially_filled", qty: 50, filledQty: 20 });
  expect(s.openStops().map((o) => o.qty)).toEqual([20]);
});

test("enter, no fill within 10s: thesis stays watching, order left open, no stop", async () => {
  const s = execSetup();
  s.fake.state.fillMode = "none";
  const thesis = s.watch();
  expect(await s.run(5, thesis, s.intent(thesis, "enter"), buy(50))).toEqual({ submitted: true, filledQty: 0 });
  expect(s.sleeps()).toBe(10);
  expect(s.thesis(thesis.id).status).toBe("watching");
  expect(s.rows()).toMatchObject([{ role: "entry", status: "accepted", filledQty: 0 }]);
  expect(s.brokerOrder(`r5-t${thesis.id}-entry`).status).toBe("accepted");
  expect(s.openStops()).toEqual([]);
  expect(s.types()).toEqual(["order.submitted", "order.unfilled"]);
});

test("exit: stop cancelled first, market sell, thesis closed with intent.closeReason and exit price", async () => {
  const s = execSetup();
  const thesis = await s.enter(50);
  const stopId = s.openStops()[0]!.id;
  s.fake.state.trades.XYZ = 108;
  s.clock.t = new Date("2026-12-08T16:00:00.000Z");
  const result = await s.run(6, thesis, s.intent(thesis, "exit", { closeReason: "intraday_close" }), sell(50, true));
  expect(result).toEqual({ submitted: true, filledQty: 50 });
  expect(s.cancelled).toEqual([stopId]);
  expect(s.submitted.at(-1)).toEqual({
    clientOrderId: `r6-t${thesis.id}-exit`, symbol: "XYZ", side: "sell", type: "market", qty: 50, timeInForce: "day",
  });
  expect(s.submitted.length).toBe(3); // entry, stop, exit: the cancel came before the sell and nothing after
  expect(s.thesis(thesis.id)).toMatchObject({
    status: "closed", closeReason: "intraday_close", exitPrice: 108, qty: 0, closedAt: "2026-12-08T16:00:00.000Z",
  });
  expect(s.rows().map((r) => [r.role, r.status])).toEqual([["entry", "filled"], ["stop", "canceled"], ["exit", "filled"]]);
  expect(s.fake.state.positions).toEqual([]);
  expect(s.openStops()).toEqual([]);
});

test("an exit without a close reason closes the thesis as thesis_exit", async () => {
  const s = execSetup();
  const thesis = await s.enter(50);
  await s.run(6, thesis, s.intent(thesis, "exit"), sell(50, true));
  expect(s.thesis(thesis.id).closeReason).toBe("thesis_exit");
});

test("trim: sells decision.qty, thesis qty reduced, stop re-created for the remainder", async () => {
  const s = execSetup();
  const thesis = await s.enter(50);
  const result = await s.run(6, thesis, s.intent(thesis, "trim", { trimFraction: 0.4 }), sell(20, false));
  expect(result).toEqual({ submitted: true, filledQty: 20 });
  expect(s.thesis(thesis.id)).toMatchObject({ status: "active", qty: 30 });
  expect(s.openStops().map((o) => [o.qty, o.stopPrice, o.clientOrderId])).toEqual([[30, 96, `r6-t${thesis.id}-stop-1`]]);
  expect(s.rows().map((r) => [r.role, r.status, r.qty])).toEqual([
    ["entry", "filled", 50], ["stop", "canceled", 50], ["trim", "filled", 20], ["stop", "accepted", 30],
  ]);
});

test("add: thesis qty increased, adds 1, stop resized", async () => {
  const s = execSetup();
  const thesis = await s.enter(30);
  const result = await s.run(6, thesis, s.intent(thesis, "add"), buy(20));
  expect(result).toEqual({ submitted: true, filledQty: 20 });
  expect(s.thesis(thesis.id)).toMatchObject({ status: "active", qty: 50, adds: 1 });
  expect(s.openStops().map((o) => o.qty)).toEqual([50]);
  expect(s.rows().map((r) => [r.role, r.status])).toEqual([["entry", "filled"], ["stop", "canceled"], ["add", "filled"], ["stop", "accepted"]]);
});

test("gate run_no_trade: nothing submitted, intent.deferred emitted", async () => {
  const s = execSetup();
  const thesis = s.watch();
  const result = await s.run(5, thesis, s.intent(thesis, "enter"), buy(50), { allowed: false, reason: "run_no_trade" });
  expect(result).toEqual({ submitted: false, filledQty: 0 });
  expect(s.submitted).toEqual([]);
  expect(s.rows()).toEqual([]);
  expect(s.events().map((e) => [e.type, e.symbol, e.thesisId])).toEqual([["intent.deferred", "XYZ", thesis.id]]);
});

test("gate kill_switch and dry_run: nothing submitted, order.blocked emitted with the reason", async () => {
  const s = execSetup();
  const thesis = s.watch();
  await s.run(5, thesis, s.intent(thesis, "enter"), buy(50), { allowed: false, reason: "kill_switch" });
  await s.run(5, thesis, s.intent(thesis, "enter"), buy(50), { allowed: false, reason: "dry_run" });
  expect(s.submitted).toEqual([]);
  expect(s.events().map((e) => [e.type, (e.data as { reason: string; qty: number }).reason, (e.data as { qty: number }).qty])).toEqual([
    ["order.blocked", "kill_switch", 50],
    ["order.blocked", "dry_run", 50],
  ]);
  expect(s.thesis(thesis.id).status).toBe("watching");
});

test("duplicate client order id resolves to the existing order", async () => {
  const s = execSetup();
  s.fake.state.fillMode = "none";
  const thesis = s.watch();
  await s.run(5, thesis, s.intent(thesis, "enter"), buy(50));
  // The same run asks again (for example after a lost response). The broker already has this client order id.
  const again = await s.run(5, thesis, s.intent(thesis, "enter"), buy(50));
  expect(again).toEqual({ submitted: false, filledQty: 0 });
  expect(s.fake.state.orders.length).toBe(1);
  expect(s.rows().length).toBe(1);
});

test("a broker rejection is logged as an error and does not throw; a server error does throw", async () => {
  const s = execSetup();
  const thesis = s.watch();
  s.fake.state.failNext.submitOrder = new AlpacaError(403, "insufficient buying power");
  expect(await s.run(5, thesis, s.intent(thesis, "enter"), buy(50))).toEqual({ submitted: false, filledQty: 0 });
  expect(s.events().map((e) => [e.type, e.level])).toEqual([["order.rejected", "error"]]);
  expect(s.rows()).toEqual([]);

  s.fake.state.failNext.submitOrder = new AlpacaError(500, "boom");
  await expect(s.run(6, thesis, s.intent(thesis, "enter"), buy(50))).rejects.toThrow("boom");
  expect(s.thesis(thesis.id).status).toBe("watching");
});

test("each submitted order and each fill sends one alert", async () => {
  const s = execSetup();
  const thesis = await s.enter(50);
  expect(s.alerts.map((a) => a.title)).toEqual(["Order: buy 50 XYZ", "Filled: bought 50 XYZ @ 100.00", "Order: stop 50 XYZ @ 96.00"]);
  s.alerts.length = 0;
  await s.run(6, thesis, s.intent(thesis, "exit"), sell(50, true));
  expect(s.alerts.map((a) => a.title)).toEqual(["Order: sell 50 XYZ", "Filled: sold 50 XYZ @ 100.00"]);
});

test("ensureStops replaces a stop whose price differs from the thesis", async () => {
  const s = execSetup();
  const thesis = await s.enter(50);
  const oldStop = s.openStops()[0]!.id;
  reviseThesis(s.db, thesis.id, { stopPrice: 97 }, 6, s.clock.t);
  await ensureStops(s.deps, 6, OPEN);
  expect(s.cancelled).toEqual([oldStop]);
  expect(s.openStops().map((o) => [o.qty, o.stopPrice, o.clientOrderId])).toEqual([[50, 97, `r6-t${thesis.id}-stop-1`]]);
  // A second pass finds everything in place and does nothing.
  await ensureStops(s.deps, 7, OPEN);
  expect(s.submitted.length).toBe(3);
});

test("ensureStops does nothing under kill_switch or dry_run, and still works in a run that cannot trade", async () => {
  const s = execSetup();
  await s.enter(50);
  await s.fake.trading.cancelOrder(s.openStops()[0]!.id);
  await ensureStops(s.deps, 6, { allowed: false, reason: "kill_switch" });
  await ensureStops(s.deps, 6, { allowed: false, reason: "dry_run" });
  expect(s.openStops()).toEqual([]);
  await ensureStops(s.deps, 6, { allowed: false, reason: "run_no_trade" });
  expect(s.openStops().map((o) => o.qty)).toEqual([50]);
});

test("a stop the broker refuses is logged as an error and alerted", async () => {
  const s = execSetup();
  await s.enter(50);
  await s.fake.trading.cancelOrder(s.openStops()[0]!.id);
  s.alerts.length = 0;
  s.fake.state.failNext.submitOrder = new AlpacaError(422, "stop price must be below the market");
  await ensureStops(s.deps, 6, OPEN);
  expect(s.events().at(-1)).toMatchObject({ type: "stop.rejected", level: "error", symbol: "XYZ" });
  expect(s.alerts.map((a) => a.title)).toEqual(["No stop on XYZ"]);
});
