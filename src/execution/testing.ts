import { createFakeAlpaca } from "../alpaca/fake";
import type { OrderRequest } from "../alpaca/types";
import { openDb } from "../db";
import { orders } from "../db/schema";
import type { Intent } from "../decider/types";
import { createEventLog } from "../log/events";
import type { RiskDecision } from "../risk/engine";
import { TEST_FIELDS, eventsOf } from "../testing";
import { createThesis, getThesis } from "../thesis/store";
import type { Thesis, ThesisFields } from "../thesis/types";
import { type ExecDeps, type TradeGate, executeDecision } from "./executor";

export const OPEN: TradeGate = { allowed: true };

/** A fake broker, an in-memory database and helpers shared by the executor and reconcile tests. */
export function execSetup() {
  const db = openDb(":memory:");
  const fake = createFakeAlpaca({ trades: { XYZ: 100 } });
  const clock = { t: new Date("2026-12-08T15:00:00.000Z") };
  const alerts: Array<{ title: string; message: string; priority?: number }> = [];
  const submitted: OrderRequest[] = [];
  const cancelled: string[] = [];
  let sleeps = 0;
  const trading = {
    ...fake.trading,
    submitOrder: (req: OrderRequest) => (submitted.push(req), fake.trading.submitOrder(req)),
    cancelOrder: (id: string) => (cancelled.push(id), fake.trading.cancelOrder(id)),
  };
  const deps: ExecDeps = {
    db, trading, log: createEventLog(db, null, { now: () => clock.t }), now: () => clock.t,
    alerts: { send: async (title, message, priority) => void alerts.push({ title, message, priority }) },
    sleep: async () => void sleeps++,
  };

  const watch = (symbol = "XYZ", fields: Partial<ThesisFields> = {}): Thesis =>
    createThesis(db, { symbol, fields: { ...TEST_FIELDS, ...fields }, runId: 1, catalystPrice: 100, now: clock.t });
  const intent = (thesis: Thesis, action: Intent["action"], over: Partial<Intent> = {}): Intent => ({
    thesisId: thesis.id, symbol: thesis.symbol, action, trimFraction: null, reason: "because", source: "review", closeReason: null, ...over,
  });
  const run = (runId: number, thesis: Thesis, i: Intent, decision: Extract<RiskDecision, { ok: true }>, gate: TradeGate = OPEN) =>
    executeDecision(deps, { runId, intent: i, thesis: getThesis(db, thesis.id)!, decision, gate });
  /** Enters `qty` shares of a fresh thesis in run 5 and returns the now-active thesis. */
  const enter = async (qty = 50, symbol = "XYZ"): Promise<Thesis> => {
    fake.state.trades[symbol] ??= 100;
    const thesis = watch(symbol);
    await run(5, thesis, intent(thesis, "enter"), { ok: true, side: "buy", qty, limitPrice: 100.2 });
    return getThesis(db, thesis.id)!;
  };

  return {
    db, fake, clock, deps, alerts, submitted, cancelled, watch, intent, run, enter,
    sleeps: () => sleeps,
    thesis: (id: number) => getThesis(db, id)!,
    rows: () => db.select().from(orders).orderBy(orders.id).all(),
    events: () => eventsOf(db),
    types: () => eventsOf(db).map((e) => e.type),
    openStops: (symbol = "XYZ") =>
      fake.state.orders.filter((o) => o.symbol === symbol && o.type === "stop" && ["new", "accepted"].includes(o.status)),
    brokerOrder: (clientOrderId: string) => fake.state.orders.find((o) => o.clientOrderId === clientOrderId)!,
  };
}
