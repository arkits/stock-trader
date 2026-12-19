import { and, eq, lt, notInArray } from "drizzle-orm";
import { AlpacaError, type BrokerOrder } from "../alpaca/types";
import { orders } from "../db/schema";
import { getSetting, setSetting } from "../db/settings";
import { DONE_STATUSES, type ExecDeps, type OrderRow, type TradeGate, cancelAndSync, ensureStops, syncOrder, syncThesisOrders } from "../execution/executor";
import { roundPrice } from "../lib/price";
import { closeThesis, createThesis, getOpenThesisBySymbol, getThesis, listTheses, markEntered, setQty } from "../thesis/store";

const DAY_MS = 86_400_000;
const ADOPT_STOP_PCT = 0.08;
const ADOPT_TARGET_PCT = 0.1;
/** The shape of every client order id the bot makes (see `clientOrderId`); anything else was placed by a person. */
export const BOT_ORDER_ID = /^r\d+-t\d+-/;

/**
 * Makes the bot's records agree with the broker before anything is decided:
 * fills that arrived between runs, stale entries, stop-outs, positions changed by hand, and positions the bot never opened.
 * The broker is the source of truth for what is held.
 */
export async function reconcile(deps: ExecDeps, runId: number, gate: TradeGate): Promise<void> {
  const { db, log, trading } = deps;
  const now = deps.now();
  // A dry run sends nothing to the broker, cancels included: it may be a local test run against the live paper account.
  const readOnly = !gate.allowed && gate.reason === "dry_run";
  const unfinished = (): OrderRow[] => db.select().from(orders).where(notInArray(orders.status, DONE_STATUSES)).all();

  // 1. Refresh every order that could still have changed, and apply fills the thesis has not seen.
  for (const row of unfinished()) {
    let broker: BrokerOrder | null;
    try {
      broker = row.alpacaOrderId ? await trading.getOrder(row.alpacaOrderId) : await trading.getOrderByClientId(row.clientOrderId);
    } catch (err) {
      if (!(err instanceof AlpacaError) || err.status !== 404) throw err;
      broker = null;
    }
    if (!broker && !row.alpacaOrderId) {
      // A timed-out submission can become visible by client ID after the first lookup.
      await (deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(1000);
      broker = await trading.getOrderByClientId(row.clientOrderId);
    }
    if (!broker) {
      db.update(orders).set({ status: "missing" }).where(eq(orders.id, row.id)).run();
      log.emit({ type: "reconcile.order_missing", level: "warn", symbol: row.symbol, thesisId: row.thesisId, message: `the broker does not know order ${row.clientOrderId}` });
      continue;
    }
    await syncOrder(deps, row, broker);
  }

  // 2. An entry that did not fill in its own run is not chased: prices have moved, the next review decides again.
  const stale = db
    .select()
    .from(orders)
    .where(and(eq(orders.side, "buy"), lt(orders.runId, runId), notInArray(orders.status, DONE_STATUSES)))
    .all();
  for (const row of stale) {
    if (!row.alpacaOrderId) continue;
    if (readOnly) {
      log.emit({ type: "reconcile.cancel_skipped", symbol: row.symbol, thesisId: row.thesisId, message: `dry run: ${row.role} order from run ${row.runId} left open` });
      continue;
    }
    const final = await cancelAndSync(deps, await trading.getOrder(row.alpacaOrderId));
    log.emit({
      type: "order.cancelled_unfilled", symbol: row.symbol, thesisId: row.thesisId,
      message: `${row.role} order from run ${row.runId} cancelled with ${Math.floor(final.filledQty)} of ${row.qty} filled`,
      data: { clientOrderId: row.clientOrderId, filledQty: Math.floor(final.filledQty), qty: row.qty, status: final.status },
    });
  }

  // 2b. A buy the bot sent but never recorded (the process died between the broker's yes and the insert) is cancelled:
  // nothing tracks it, so it could fill with no stop, and the next review would send the same entry again.
  const known = new Set(db.select({ id: orders.alpacaOrderId }).from(orders).all().map((r) => r.id));
  for (const open of await trading.getOpenOrders()) {
    if (open.side !== "buy" || known.has(open.id) || !BOT_ORDER_ID.test(open.clientOrderId)) continue;
    if (readOnly) {
      log.emit({ type: "reconcile.cancel_skipped", symbol: open.symbol, message: `dry run: unrecorded buy ${open.clientOrderId} left open` });
      continue;
    }
    const final = await cancelAndSync(deps, open);
    log.emit({
      type: "reconcile.orphan_order", level: "warn", symbol: open.symbol,
      message: `open buy ${open.clientOrderId} has no record here; cancelled with ${Math.floor(final.filledQty)} of ${open.qty} filled`,
      data: { clientOrderId: open.clientOrderId, alpacaOrderId: open.id, qty: open.qty, filledQty: final.filledQty, status: final.status },
    });
  }

  const today = now.toISOString().slice(0, 10);
  const positions = await trading.getPositions();
  const heldBySymbol = new Map(positions.map((p) => [p.symbol, p]));

  // 2c. The bot never sells short. A negative position means something went wrong, and it needs a person: the bot
  // does not know why it exists, so it neither covers it nor manages it. Logged every run, alerted once a day.
  for (const position of positions) {
    if (position.qty >= 0) continue;
    log.emit({
      type: "reconcile.short_position", level: "error", symbol: position.symbol,
      message: `the account is short ${Math.abs(position.qty)} ${position.symbol}; the bot does not manage short positions`, data: { qty: position.qty, marketValue: position.marketValue },
    });
    const key = `short_alerted_on:${position.symbol}`;
    if (getSetting(db, key) === today) continue;
    await deps.alerts.send(`Short position in ${position.symbol}`, `The account is short ${Math.abs(position.qty)} shares. The bot never sells short and will not touch this. Close it by hand.`, 9);
    setSetting(db, key, today);
  }

  // 3. Active theses against what is really held.
  for (const thesis of listTheses(db, "active")) {
    const held = Math.floor(heldBySymbol.get(thesis.symbol)?.qty ?? 0);
    if (held < 1) {
      // The stop may have filled after step 1 read it. Read the thesis's orders once more before blaming a person.
      await syncThesisOrders(deps, thesis.id);
      if (getThesis(db, thesis.id)?.status === "closed") continue;
      // A stop-out was already applied in step 1. Anything else that emptied the position happened outside the bot.
      closeThesis(db, thesis.id, "manual", { exitPrice: null, now });
      log.emit({ type: "thesis.closed", level: "warn", symbol: thesis.symbol, thesisId: thesis.id, message: "the position is gone and no bot order explains it; closed as manual", data: { closeReason: "manual" } });
    } else if (held !== thesis.qty) {
      setQty(db, thesis.id, held);
      log.emit({ type: "reconcile.qty_adjusted", level: "warn", symbol: thesis.symbol, thesisId: thesis.id, message: `thesis had ${thesis.qty} shares, the broker holds ${held}`, data: { was: thesis.qty, now: held } });
    }
  }

  // 4. Positions with no active thesis: adopt whole shares, ignore dust.
  const dust: string[] = [];
  for (const position of positions) {
    if (position.qty < 0) continue; // reported above
    const held = Math.floor(position.qty);
    const thesis = getOpenThesisBySymbol(db, position.symbol);
    if (thesis?.status === "active") continue;
    if (held < 1) {
      dust.push(position.symbol);
      continue;
    }
    if (thesis) {
      // Watched, and now held without a bot order: someone bought it by hand. Manage it under the thesis that exists.
      markEntered(db, thesis.id, { price: position.avgEntryPrice, qty: held, now });
      log.emit({ type: "reconcile.qty_adjusted", level: "warn", symbol: position.symbol, thesisId: thesis.id, message: `watched symbol is now held (${held} shares) without a bot order`, data: { was: 0, now: held } });
      continue;
    }
    const price = position.currentPrice;
    const adopted = createThesis(db, {
      symbol: position.symbol,
      runId,
      catalystPrice: price,
      now,
      fields: {
        catalyst: "inherited position", newsIds: [], rationale: "Position existed before the bot managed it.", horizon: "weeks",
        reviewBy: new Date(now.getTime() + 7 * DAY_MS).toISOString().slice(0, 10), entryMaxPrice: price,
        targetPrice: roundPrice(price * (1 + ADOPT_TARGET_PCT)), stopPrice: roundPrice(price * (1 - ADOPT_STOP_PCT)),
        invalidation: ["The first review finds no reason to keep holding it."], confidence: 0.5,
      },
    });
    // The bot's result is measured from the day it took the position over, not from what was paid before it.
    markEntered(db, adopted.id, { price, qty: held, now });
    log.emit({
      type: "thesis.adopted", symbol: position.symbol, thesisId: adopted.id,
      message: `adopted ${held} shares held outside the bot; stop set ${ADOPT_STOP_PCT * 100}% below the price`,
      data: { qty: held, avgEntryPrice: position.avgEntryPrice, price, stopPrice: adopted.current.stopPrice },
    });
  }
  // Dust never changes, so it is worth one line a day, not one a run.
  if (dust.length && getSetting(db, "dust_logged_on") !== today) {
    for (const symbol of dust) {
      log.emit({ type: "reconcile.dust", symbol, message: `under one share of ${symbol} is held; ignored`, data: { qty: heldBySymbol.get(symbol)!.qty } });
    }
    setSetting(db, "dust_logged_on", today);
  }

  // 5. Every held position ends the reconcile with the stop its thesis asks for.
  await ensureStops(deps, runId, gate);
}
