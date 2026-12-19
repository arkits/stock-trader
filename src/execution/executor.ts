import { and, count, eq, notInArray } from "drizzle-orm";
import type { Alerts } from "../alerts";
import { AlpacaError, type BrokerOrder, type OrderRequest, type TradingClient } from "../alpaca/types";
import type { Db } from "../db";
import { orders } from "../db/schema";
import type { Intent } from "../decider/types";
import type { EventLog, Now } from "../log/events";
import type { RiskDecision } from "../risk/engine";
import { addShares, closeThesis, getThesis, listTheses, markEntered, setQty } from "../thesis/store";
import { roundPrice } from "../lib/price";
import type { CloseReason, Thesis } from "../thesis/types";

export type OrderRole = "entry" | "add" | "trim" | "exit" | "stop";
export type TradeGate = { allowed: true } | { allowed: false; reason: "run_no_trade" | "kill_switch" | "dry_run" };
export type ExecDeps = { db: Db; trading: TradingClient; log: EventLog; alerts: Alerts; now: Now; sleep?: (ms: number) => Promise<void> };
export type OrderRow = typeof orders.$inferSelect;

/** Statuses after which the broker will not change an order again. `missing` is ours: the broker no longer knows it. */
export const DONE_STATUSES = ["filled", "canceled", "expired", "rejected", "replaced", "missing"];
const isDone = (status: string): boolean => DONE_STATUSES.includes(status);

const FILL_POLLS = 10;
const CANCEL_POLLS = 5;
const POLL_MS = 1000;
/** Broker answers that mean "this order is not acceptable", as opposed to "the broker is unwell". */
const REJECTION_STATUSES = [400, 403, 422];

const money = (n: number): string => n.toFixed(2);
const sleeper = (deps: ExecDeps) => deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const isRejection = (err: unknown): err is AlpacaError => err instanceof AlpacaError && REJECTION_STATUSES.includes(err.status);

/** Derived from run, thesis and action so the same decision can never be submitted twice. */
export function clientOrderId(runId: number, thesisId: number, role: OrderRole, seq?: number): string {
  return `r${runId}-t${thesisId}-${role}${seq === undefined ? "" : `-${seq}`}`;
}

async function pollUntil(deps: ExecDeps, order: BrokerOrder, tries: number, done: (o: BrokerOrder) => boolean): Promise<BrokerOrder> {
  let current = order;
  for (let i = 0; i < tries && !done(current); i++) {
    await sleeper(deps)(POLL_MS);
    current = await deps.trading.getOrder(current.id);
  }
  return current;
}

/**
 * Brings a stored order up to date with the broker and applies any fill the thesis has not seen yet.
 * The stored filledQty is, by construction, the quantity already applied to the thesis. Returns the newly applied shares.
 */
export async function syncOrder(deps: ExecDeps, row: OrderRow, broker: BrokerOrder): Promise<number> {
  // Commit the applied quantity and thesis transition together before doing any asynchronous work.
  const result = deps.db.transaction(() => applyFill(deps, row, broker));
  if (!result) return 0;
  await deps.alerts.send(result.title, result.message, result.priority);
  return result.delta;
}

function applyFill(deps: ExecDeps, row: OrderRow, broker: BrokerOrder) {
  const { db, log } = deps;
  const filled = Math.floor(broker.filledQty);
  const delta = filled - row.filledQty;
  const intent = (row.raw as { intent?: Intent | null } | null)?.intent ?? null;
  db.update(orders)
    .set({
      status: broker.status, alpacaOrderId: broker.id, submittedAt: broker.submittedAt, filledQty: Math.max(filled, row.filledQty),
      filledAvgPrice: broker.filledAvgPrice ?? row.filledAvgPrice, filledAt: broker.filledAt ?? row.filledAt, raw: { intent, broker },
    })
    .where(eq(orders.id, row.id))
    .run();
  if (delta <= 0) return null;

  const { symbol, thesisId, role } = row;
  const at = broker.filledAt ? new Date(broker.filledAt) : null;
  const fillTime = at && Number.isFinite(at.getTime()) ? at : deps.now();
  const avg = broker.filledAvgPrice ?? row.limitPrice ?? row.stopPrice ?? 0;
  // The broker reports one average for the whole order; the price of just the shares new since the last sync follows from it.
  const before = row.filledQty * (row.filledAvgPrice ?? avg);
  const incremental = row.filledQty > 0 && row.filledAvgPrice !== null ? (avg * filled - before) / delta : avg;
  const price = incremental > 0 ? incremental : avg;
  const verb = row.side === "buy" ? "bought" : "sold";
  log.emit({
    type: "order.filled", symbol, thesisId, message: `${role}: ${verb} ${delta} ${symbol} @ ${money(price)}`,
    data: { role, side: row.side, qty: delta, totalFilled: filled, orderQty: row.qty, price, partial: filled < row.qty, clientOrderId: row.clientOrderId },
  });

  const thesis = getThesis(db, thesisId);
  if (!thesis || thesis.status === "closed") {
    log.emit({
      type: "order.fill_orphaned", level: "warn", symbol, thesisId,
      message: `a ${role} order filled but its thesis is ${thesis ? "closed" : "missing"}; reconcile will pick the position up`,
    });
  } else if (row.side === "buy") {
    if (thesis.status === "watching") {
      markEntered(db, thesisId, { price, qty: delta, now: fillTime });
      log.emit({ type: "thesis.entered", symbol, thesisId, message: `entered ${delta} @ ${money(price)}`, data: { qty: delta, price } });
    } else {
      addShares(db, thesisId, { qty: delta, price, countAdd: role === "add" && row.filledQty === 0 });
    }
  } else {
    const remaining = thesis.qty - delta;
    if (remaining <= 0 || (role === "exit" && broker.status === "filled")) {
      const closeReason: CloseReason = role === "stop" ? "stop" : (intent?.closeReason ?? "thesis_exit");
      closeThesis(db, thesisId, closeReason, { exitPrice: price, now: fillTime });
      log.emit({ type: "thesis.closed", symbol, thesisId, message: `${closeReason} @ ${money(price)}`, data: { closeReason, exitPrice: price } });
    } else {
      setQty(db, thesisId, remaining);
    }
  }

  const title = role === "stop" ? `Stopped out: sold ${delta} ${symbol} @ ${money(price)}` : `Filled: ${verb} ${delta} ${symbol} @ ${money(price)}`;
  return { delta, title, message: intent?.reason ?? `${role} order ${row.clientOrderId}`, priority: role === "stop" ? 8 : 5 };
}

/** Cancels an order, waits for the broker to confirm, and syncs our copy (a fill may have raced the cancel). */
export async function cancelAndSync(deps: ExecDeps, order: BrokerOrder): Promise<BrokerOrder> {
  try {
    await deps.trading.cancelOrder(order.id);
  } catch (err) {
    // 404 or 422 here means the order is already finished; the poll below reads its final state.
    if (!(err instanceof AlpacaError) || ![404, 422].includes(err.status)) throw err;
  }
  const final = await pollUntil(deps, await deps.trading.getOrder(order.id), CANCEL_POLLS, (o) => isDone(o.status));
  const row = deps.db.select().from(orders).where(eq(orders.clientOrderId, order.clientOrderId)).get();
  if (row) await syncOrder(deps, row, final);
  if (!isDone(final.status) || final.status === "replaced") {
    throw new Error(`Cancellation unresolved for ${order.symbol} (${final.status})`);
  }
  return final;
}

/** Submits one order and stores it. Null means the broker refused it (logged); a broker outage throws instead. */
async function submit(
  deps: ExecDeps,
  a: { runId: number; thesis: Thesis; role: OrderRole; req: OrderRequest; intent: Intent | null }
): Promise<{ row: OrderRow; broker: BrokerOrder; isNew: boolean } | null> {
  const { db, log } = deps;
  const { req, thesis, role } = a;
  // Persist the client ID before the network call. Reconciliation can recover a lost response or a crash.
  let row = db.select().from(orders).where(eq(orders.clientOrderId, req.clientOrderId)).get();
  if (!row) {
    row = db
      .insert(orders)
      .values({
        clientOrderId: req.clientOrderId, alpacaOrderId: null, thesisId: thesis.id, runId: a.runId, symbol: req.symbol, side: req.side,
        role, type: req.type, qty: req.qty, limitPrice: req.limitPrice ?? null, stopPrice: req.stopPrice ?? null, status: "submitting",
        submittedAt: deps.now().toISOString(), filledQty: 0, raw: { intent: a.intent },
      })
      .returning()
      .get();
  }
  let broker: BrokerOrder;
  let isNew = true;
  try {
    broker = await deps.trading.submitOrder(req);
  } catch (err) {
    if (!isRejection(err)) {
      // A timeout or a 5xx does not say the order was not taken. If the broker has it, carry on from it; an order
      // nobody tracks could fill with no stop and would be sent a second time by the next run.
      const landed = await deps.trading.getOrderByClientId(req.clientOrderId).catch(() => null);
      if (!landed) throw err;
      log.emit({
        type: "order.recovered", level: "warn", symbol: req.symbol, thesisId: thesis.id,
        message: `the ${role} order reached the broker although the request failed: ${err instanceof Error ? err.message : String(err)}`,
        data: { role, clientOrderId: req.clientOrderId, alpacaOrderId: landed.id },
      });
      broker = landed;
    } else {
      const existing = /client_order_id/i.test(err.message) ? await deps.trading.getOrderByClientId(req.clientOrderId) : null;
      if (!existing) {
        if (row.status === "submitting") db.update(orders).set({ status: "rejected" }).where(eq(orders.id, row.id)).run();
        log.emit({
          type: role === "stop" ? "stop.rejected" : "order.rejected", level: "error", symbol: req.symbol, thesisId: thesis.id,
          message: `broker refused the ${role} order: ${err.message}`, data: { role, request: req, status: err.status },
        });
        return null;
      }
      broker = existing; // this exact decision was already sent; carry on from the order that exists
      isNew = false;
    }
  }

  // Leave the row unfinished until syncOrder applies its fills, even on an immediate fill.
  db.update(orders).set({ alpacaOrderId: broker.id, submittedAt: broker.submittedAt }).where(eq(orders.id, row.id)).run();
  if (isNew) {
    const what =
      role === "stop" ? `stop ${req.qty} ${req.symbol} @ ${money(req.stopPrice!)}` : `${req.side} ${req.qty} ${req.symbol}`;
    log.emit({
      type: "order.submitted", symbol: req.symbol, thesisId: thesis.id, message: `${role}: ${what}`,
      data: { role, side: req.side, type: req.type, qty: req.qty, limitPrice: req.limitPrice ?? null, stopPrice: req.stopPrice ?? null, clientOrderId: req.clientOrderId, alpacaOrderId: broker.id },
    });
    await deps.alerts.send(`Order: ${what}`, a.intent?.reason ?? `protects the ${thesis.symbol} position`, role === "stop" ? 2 : 4);
  }
  return { row, broker, isNew };
}

/** Brings one thesis's unfinished orders up to date with the broker, applying any fill the thesis has not seen. */
export async function syncThesisOrders(deps: ExecDeps, thesisId: number): Promise<void> {
  const rows = deps.db.select().from(orders).where(and(eq(orders.thesisId, thesisId), notInArray(orders.status, DONE_STATUSES))).all();
  for (const row of rows) {
    try {
      const order = row.alpacaOrderId ? await deps.trading.getOrder(row.alpacaOrderId) : await deps.trading.getOrderByClientId(row.clientOrderId);
      if (order) await syncOrder(deps, row, order);
    } catch (err) {
      if (!(err instanceof AlpacaError) || err.status !== 404) throw err; // reconcile marks an order the broker lost
    }
  }
}

/**
 * Takes the resting stop out of the way before another order for the same stock. The broker refuses a buy, and holds
 * the shares against a sell, while the stop rests. Returns the thesis if it is still held afterwards, or null when a
 * stop fill (seen now, or racing the cancel) has closed it.
 */
async function liftStop(deps: ExecDeps, thesis: Thesis): Promise<Thesis | null> {
  await syncThesisOrders(deps, thesis.id);
  const stops = (await deps.trading.getOpenOrders()).filter((o) => o.symbol === thesis.symbol);
  if (stops.some((o) => o.type !== "stop" || o.side !== "sell")) {
    throw new Error(`Another order is working for ${thesis.symbol}`);
  }
  for (const stop of stops) await cancelAndSync(deps, stop);
  const current = getThesis(deps.db, thesis.id);
  if (current?.status === "active") return current;
  deps.log.emit({ type: "order.skipped", symbol: thesis.symbol, thesisId: thesis.id, message: "the position was already closed by its stop; nothing sent" });
  return null;
}

/**
 * Makes every held position's stop order match its thesis: right quantity, right price, exactly one.
 * This single mechanism covers fresh entries, partial fills, adds, trims, revised stops and stops that went missing.
 */
export async function ensureStops(deps: ExecDeps, runId: number, gate: TradeGate, onlyThesisId?: number): Promise<void> {
  // A run that cannot trade (pre-market, after the close) may still protect positions. The kill switch and dry run send nothing at all.
  if (!gate.allowed && gate.reason !== "run_no_trade") return;
  const active = listTheses(deps.db, "active").filter((t) => onlyThesisId === undefined || t.id === onlyThesisId);
  if (active.length === 0) return;
  const [positions, open] = await Promise.all([deps.trading.getPositions(), deps.trading.getOpenOrders()]);

  const failures: unknown[] = [];
  for (const thesis of active) {
    try {
      await protect(thesis);
    } catch (err) {
      failures.push(err);
      await alertProtection(deps, thesis, err);
    }
  }
  if (failures.length) throw failures[0];

  async function protect(thesis: Thesis) {
    let held = Math.floor(positions.find((p) => p.symbol === thesis.symbol)?.qty ?? 0);
    if (held < 1) return;
    const sells = open.filter((o) => o.symbol === thesis.symbol && o.side === "sell");
    const stops = sells.filter((o) => o.type === "stop");
    if (sells.length > stops.length) return; // an exit or trim is still working and holds the shares

    const stopPrice = roundPrice(thesis.current.stopPrice);
    if (stops.some((o) => o.status === "pending_cancel" || o.status === "pending_replace")) {
      throw new Error(`Stop change still pending for ${thesis.symbol}`);
    }
    const inPlace = stops.length === 1 && stops[0]!.qty - stops[0]!.filledQty === held && stops[0]!.stopPrice !== null && stops[0]!.stopPrice === stopPrice;
    if (inPlace) return;
    for (const stale of stops) await cancelAndSync(deps, stale);

    const fresh = getThesis(deps.db, thesis.id);
    if (!fresh || fresh.status !== "active") return; // the stop filled while it was being replaced
    if (stops.length) {
      // A partial fill during cancellation can change the available quantity.
      held = Math.floor((await deps.trading.getPositions()).find((p) => p.symbol === thesis.symbol)?.qty ?? 0);
      if (held < 1) return;
    }
    const seq = deps.db.select({ n: count() }).from(orders).where(and(eq(orders.thesisId, thesis.id), eq(orders.role, "stop"))).get()?.n ?? 0;
    const placed = await submit(deps, {
      runId, thesis, role: "stop", intent: null,
      req: { clientOrderId: clientOrderId(runId, thesis.id, "stop", seq), symbol: thesis.symbol, side: "sell", type: "stop", qty: held, stopPrice, timeInForce: "gtc" },
    });
    if (placed) {
      await syncOrder(deps, placed.row, placed.broker);
      if (isDone(placed.broker.status) && placed.broker.status !== "filled") throw new Error(`Stop ${placed.broker.status}`);
    } else {
      await deps.alerts.send(`No stop on ${thesis.symbol}`, `The broker refused a stop for ${held} shares at ${money(stopPrice)}. The position is unprotected.`, 9);
    }
  }
}

async function alertProtection(deps: ExecDeps, thesis: Thesis, err: unknown) {
  const message = `Check ${thesis.symbol} orders and stop coverage immediately. ${String(err)}`;
  deps.log.emit({ type: "stop.unverified", level: "error", symbol: thesis.symbol, thesisId: thesis.id, message, error: err });
  await deps.alerts.send(`Stop unverified on ${thesis.symbol}`, message, 9);
}

type Execution = {
  runId: number; intent: Intent; thesis: Thesis; decision: Extract<RiskDecision, { ok: true }>; gate: TradeGate;
  canSubmit?: () => boolean;
};

/** Resolve raced fills and outstanding buys before restoring protection. Never guess how many shares remain. */
async function recoverProtection(deps: ExecDeps, a: Execution) {
  const { thesis, runId, gate } = a;
  await syncThesisOrders(deps, thesis.id);
  const unsettled = deps.db.select().from(orders).where(and(eq(orders.thesisId, thesis.id), notInArray(orders.status, DONE_STATUSES))).all();
  for (const row of unsettled) {
    if (row.role === "stop" && !row.alpacaOrderId) throw new Error("Cannot verify the previous stop");
    if (row.status !== "pending_cancel" && row.status !== "pending_replace") continue;
    // A late cancellation may finish after the original timeout. Only repair protection, never resume the trade.
    if (!row.alpacaOrderId) throw new Error("Cannot verify cancellation");
    const final = await pollUntil(deps, await deps.trading.getOrder(row.alpacaOrderId), CANCEL_POLLS, (o) => isDone(o.status));
    await syncOrder(deps, row, final);
    if (!isDone(final.status) || final.status === "replaced") throw new Error("Cannot confirm the previous cancellation");
  }
  const open = await deps.trading.getOpenOrders();
  for (const order of open) {
    if (order.symbol !== thesis.symbol) continue;
    const role = a.intent.action === "enter" ? "entry" : "add";
    if (a.decision.side === "buy" && order.side === "buy" && order.clientOrderId === clientOrderId(runId, thesis.id, role)) {
      await cancelAndSync(deps, order);
    } else if (order.type !== "stop" || order.status === "pending_cancel") {
      throw new Error(`Unresolved ${order.type} order (${order.status})`);
    }
  }
  await ensureStops(deps, runId, gate, thesis.id);
  const current = getThesis(deps.db, thesis.id);
  if (current?.status === "watching") throw new Error("Cannot verify whether the entry reached the broker");
}

export async function executeDecision(input: ExecDeps, a: Execution): Promise<{ submitted: boolean; filledQty: number }> {
  // Push notifications can take seconds. Put protection back before waiting for delivery.
  const notifications: Parameters<Alerts["send"]>[] = [];
  const deps = { ...input, alerts: { send: async (...args: Parameters<Alerts["send"]>) => void notifications.push(args) } };
  try {
    return await execute(deps, a);
  } catch (err) {
    if (a.gate.allowed) {
      try {
        await recoverProtection(deps, a);
      } catch (recoveryError) {
        await alertProtection(deps, a.thesis, recoveryError);
      }
    }
    throw err;
  } finally {
    for (const args of notifications) await input.alerts.send(...args);
  }
}

async function execute(deps: ExecDeps, a: Execution) {
  const { log, trading } = deps;
  const { intent, thesis, decision, gate, runId } = a;
  const { symbol } = thesis;
  const nothing = { submitted: false, filledQty: 0 };

  if (!gate.allowed) {
    const data = { reason: gate.reason, action: intent.action, side: decision.side, qty: decision.qty, limitPrice: decision.side === "buy" ? decision.limitPrice : null, why: intent.reason };
    if (gate.reason === "run_no_trade") {
      log.emit({ type: "intent.deferred", symbol, thesisId: thesis.id, message: `${intent.action} ${decision.qty} ${symbol}: this run does not trade`, data });
    } else {
      log.emit({ type: "order.blocked", symbol, thesisId: thesis.id, message: `${intent.action} ${decision.qty} ${symbol} not sent: ${gate.reason}`, data });
    }
    return nothing;
  }

  // A stop cancellation or position read can cross the cutoff after risk approval.
  const stillAllowed = async () => {
    if (!a.canSubmit || a.canSubmit()) return true;
    log.emit({ type: "order.skipped", symbol, thesisId: thesis.id, message: "trading gate or cutoff changed before submission" });
    await ensureStops(deps, runId, gate, thesis.id);
    return false;
  };

  if (decision.side === "buy") {
    const role: OrderRole = intent.action === "enter" ? "entry" : "add";
    if (role === "add" && !(await liftStop(deps, thesis))) return nothing;
    if (!(await stillAllowed())) return nothing;
    const placed = await submit(deps, {
      runId, thesis, role, intent,
      req: { clientOrderId: clientOrderId(runId, thesis.id, role), symbol, side: "buy", type: "limit", qty: decision.qty, limitPrice: roundPrice(decision.limitPrice), timeInForce: "day" },
    });
    if (!placed) {
      if (role === "add") await ensureStops(deps, runId, gate, thesis.id); // the stop stepped aside for an add that never went out
      return nothing;
    }
    let final = placed.isNew ? await pollUntil(deps, placed.broker, FILL_POLLS, (o) => isDone(o.status)) : placed.broker;
    await syncOrder(deps, placed.row, final);
    // Once shares are held they need their stop, and the broker refuses a stop while a buy for the same stock is open.
    // And a buy left resting under a price that ran away fills only once the price falls back, minutes after the decision.
    // So whatever has not filled by now is cancelled.
    if (!isDone(final.status)) final = await cancelAndSync(deps, final);
    const applied = deps.db.select({ filledQty: orders.filledQty }).from(orders).where(eq(orders.id, placed.row.id)).get()?.filledQty ?? 0;
    const filledQty = applied - placed.row.filledQty;
    if (role === "add" || applied > 0) await ensureStops(deps, runId, gate, thesis.id);
    if (filledQty === 0 && placed.isNew) {
      log.emit({
        type: "order.unfilled", symbol, thesisId: thesis.id, data: { status: final.status },
        message: `${role} order not filled; cancelled`,
      });
    }
    return { submitted: placed.isNew, filledQty };
  }

  // Sell. The stop holds the shares, so it goes first; and a stop that has already filled means there is nothing to sell.
  if (!(await liftStop(deps, thesis))) return nothing;
  // Sell only what the broker really holds. On an account that allows shorting, selling more would open a short.
  const held = Math.floor((await trading.getPositions()).find((p) => p.symbol === symbol)?.qty ?? 0);
  const qty = Math.min(decision.qty, held);
  if (qty < 1) {
    log.emit({
      type: "order.skipped", level: "warn", symbol, thesisId: thesis.id,
      message: `${intent.action} not sent: the broker holds no whole share of ${symbol}; the next reconcile closes the thesis`, data: { wanted: decision.qty, held },
    });
    return nothing;
  }
  if (qty < decision.qty) {
    log.emit({ type: "order.capped", level: "warn", symbol, thesisId: thesis.id, message: `selling ${qty}, not ${decision.qty}: that is all the broker holds`, data: { wanted: decision.qty, held } });
  }

  if (!(await stillAllowed())) return nothing;
  const role: OrderRole = decision.isFullExit ? "exit" : "trim";
  const placed = await submit(deps, {
    runId, thesis, role, intent,
    req: { clientOrderId: clientOrderId(runId, thesis.id, role), symbol, side: "sell", type: "market", qty, timeInForce: "day" },
  });
  let filledQty = 0;
  if (placed) {
    const final = placed.isNew ? await pollUntil(deps, placed.broker, FILL_POLLS, (o) => isDone(o.status)) : placed.broker;
    filledQty = await syncOrder(deps, placed.row, final);
    if (filledQty === 0 && placed.isNew) log.emit({ type: "order.unfilled", level: "warn", symbol, thesisId: thesis.id, message: `${role} order not filled yet`, data: { status: final.status } });
  }
  // Whatever is still held (after a trim, or a sell the broker refused) gets its stop back.
  await ensureStops(deps, runId, gate, thesis.id);
  return { submitted: placed?.isNew ?? false, filledQty };
}
