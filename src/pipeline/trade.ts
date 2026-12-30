import { and, eq, gt, gte, inArray } from "drizzle-orm";
import type { Account, Position } from "../alpaca/types";
import { orders, theses } from "../db/schema";
import { getSetting, setSetting } from "../db/settings";
import type { Intent } from "../decider/types";
import { type ExecDeps, type TradeGate, clientOrderId, executeDecision } from "../execution/executor";
import { type RiskDecision, type RuleName, atDailyLimit, evaluate } from "../risk/engine";
import type { RiskSettings } from "../risk/settings";
import { getOpenThesisBySymbol, getThesis, swapsSince } from "../thesis/store";
import type { Thesis } from "../thesis/types";
import type { LivePrice } from "./live-price";
import type { Regime } from "./signals";

/** Rejections that selling a holding can cure. */
const NO_ROOM = new Set<RuleName>(["max_open_positions", "max_invested", "insufficient_cash", "sector_cap"]);

/** Once breached during a regular session, a recovery cannot reopen buying until the next ET date. */
export async function checkDailyLoss(deps: ExecDeps, date: string, account: Account, risk: RiskSettings): Promise<boolean> {
  if (getSetting(deps.db, "loss_halted_on") === date) return true;
  if (!atDailyLimit(account, risk)) return false;
  setSetting(deps.db, "loss_halted_on", date);
  const message = `Equity $${account.equity.toFixed(2)} reached the daily loss limit from $${account.lastEquity.toFixed(2)}. No entries or adds today. Exits still run.`;
  deps.log.emit({ type: "risk.daily_loss_limit", level: "warn", message, data: { equity: account.equity, lastEquity: account.lastEquity } });
  await deps.alerts.send("Daily loss limit hit", message, 8);
  return true;
}

/** What is the same for every account in a run. */
export type TradeContext = {
  runId: number;
  regime: Regime;
  /** What the model was shown, against which the price right before each buy is compared. */
  decisionPriceOf: (symbol: string) => number | null;
  priceOf: (symbol: string) => Promise<LivePrice | null>;
  sectorOf: (symbol: string) => string | null;
  tradingDaysSince: (iso: string) => number;
  date: string;
  inSession: () => boolean;
  minutesToClose: () => number | null;
  sessionOpen: string;
};

/**
 * Takes proposals through the risk engine to the broker for one account: `deps` names its database and broker client.
 * Sells first, so exits never wait behind entries and their cash is visible to the buys. Returns the buys that filled.
 */
export async function executeIntents(
  deps: ExecDeps,
  a: TradeContext & { intents: Intent[]; account: Account; positions: Position[]; risk: RiskSettings; gate: () => TradeGate }
): Promise<{ filledBuys: Intent[] }> {
  const { db, log } = deps;
  const { runId, risk, sectorOf } = a;
  let { account, positions } = a;
  const filledBuys: Intent[] = [];
  let entriesToday = db
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.role, "entry"), gt(orders.filledQty, 0), gte(orders.submittedAt, a.sessionOpen)))
    .all().length;
  const stoppedOutRecently = (symbol: string): boolean =>
    db
      .select({ closedAt: theses.closedAt })
      .from(theses)
      .where(and(eq(theses.symbol, symbol), inArray(theses.closeReason, ["stop", "swapped"])))
      .all()
      // The session the sale happened in does not count: cooldownTradingDays whole sessions must pass after it.
      .some((t) => t.closedAt !== null && a.tradingDaysSince(t.closedAt) <= risk.cooldownTradingDays);

  let swaps = swapsSince(db, a.sessionOpen);
  let committedCash = 0;
  const committedBySector = new Map<string, number>();
  const approvedEntries: Position[] = [];
  const sectorFor = (symbol: string, held: Position[]) => {
    const name = sectorOf(symbol);
    if (name === null) return null;
    const others = new Set(
      [...held.filter((p) => p.qty >= 1), ...approvedEntries].filter((p) => p.symbol !== symbol && sectorOf(p.symbol) === name).map((p) => p.symbol)
    );
    const exposure = held.filter((p) => sectorOf(p.symbol) === name).reduce((sum, p) => sum + p.marketValue, 0);
    return { name, positions: others.size, exposure: exposure + (committedBySector.get(name) ?? 0) };
  };
  /** The risk engine's answer at the current price, for the account as it is or as it would be after a sale. */
  const assess = async (intent: Intent, thesis: Thesis, as = { account, positions }): Promise<RiskDecision> => {
    const isBuy = intent.action === "enter" || intent.action === "add";
    const live = isBuy ? await a.priceOf(intent.symbol) : null;
    const dailyLossHalted = isBuy && a.inSession() && await checkDailyLoss(deps, a.date, account, risk);
    return evaluate({
      intent, thesis, price: live?.price ?? null, stalePrice: live?.stale ?? null, decisionPrice: a.decisionPriceOf(intent.symbol), account: as.account,
      positions: [...as.positions, ...approvedEntries], committedCash, entriesToday, stoppedOutRecently: stoppedOutRecently(intent.symbol),
      dailyLossHalted, minutesToClose: a.minutesToClose(), settings: risk, regime: a.regime, sector: sectorFor(intent.symbol, as.positions),
    });
  };
  /**
   * Sells the holding a buy names so that the buy fits. Everything that could stop the buy is checked first, as if the
   * sale had happened, so a holding is not sold for a buy the risk engine would refuse anyway. Returns why not, or null
   * once the holding is sold and `account` and `positions` reflect it.
   */
  const makeRoom = async (intent: Intent, thesis: Thesis, symbol: string): Promise<string | null> => {
    const out = getOpenThesisBySymbol(db, symbol);
    const held = positions.find((p) => p.symbol === symbol && p.qty >= 1);
    if (out?.status !== "active" || !held) return `${symbol} is not held`;
    const days = out.enteredAt === null ? 0 : a.tradingDaysSince(out.enteredAt);
    if (days < risk.swapMinHoldDays) return `${symbol} has been held ${days} trading day(s), a swap needs ${risk.swapMinHoldDays}`;
    if (swaps >= risk.maxSwapsPerDay) return `${swaps} swap(s) today, the limit is ${risk.maxSwapsPerDay}`;
    const gain = thesis.current.confidence - out.current.confidence;
    if (gain < risk.swapMinConfidenceGain - 1e-9) {
      return `confidence ${thesis.current.confidence} is not ${risk.swapMinConfidenceGain} above the ${out.current.confidence} of ${symbol}`;
    }
    const without = positions.filter((p) => p.symbol !== symbol);
    const after = { account: { ...account, cash: account.cash + held.marketValue }, positions: without };
    const trial = await assess(intent, thesis, after);
    if (!trial.ok) return `the buy would still be rejected by ${trial.rule}: ${trial.detail}`;

    swaps++;
    log.emit({
      type: "swap.approved", symbol: intent.symbol, thesisId: thesis.id, message: `selling ${symbol} to make room for ${intent.symbol}`,
      data: { out: symbol, outThesisId: out.id, outConfidence: out.current.confidence, confidence: thesis.current.confidence, tradingDaysHeld: days },
    });
    const simulated = !a.gate().allowed;
    await handle({
      thesisId: out.id, symbol, action: "exit", trimFraction: null, source: intent.source, closeReason: "swapped",
      reason: `sold to make room for ${intent.symbol}: ${intent.reason}`,
    });
    if (simulated) {
      ({ account, positions } = after);
      return null;
    }
    const sold = getThesis(db, out.id);
    if (sold?.status !== "closed") return `the sale of ${symbol} has not filled yet`;
    // Both figures leave this batch's earlier buys to committedCash. The lower one wins if the broker's cash lags the sale.
    const latest = await deps.trading.getAccount();
    const proceeds = Math.floor(held.qty) * (sold.exitPrice ?? held.currentPrice);
    account = { ...latest, cash: Math.min(account.cash + proceeds, latest.cash + committedCash) };
    positions = without;
    return null;
  };
  const handle = async (intent: Intent): Promise<void> => {
    const thesis = getThesis(db, intent.thesisId);
    if (!thesis || thesis.symbol !== intent.symbol) {
      log.emit({ type: "intent.dropped", level: "warn", symbol: intent.symbol, thesisId: intent.thesisId, message: "the intent names a thesis that does not exist for this symbol", data: intent });
      return;
    }
    let decision = await assess(intent, thesis);
    let swapRefused: string | null = null;
    if (!decision.ok && intent.action === "enter" && intent.swapFor && NO_ROOM.has(decision.rule)) {
      swapRefused = await makeRoom(intent, thesis, intent.swapFor);
      // Priced again: the sale can take seconds, and the buy must not go out on the price from before it.
      if (swapRefused === null) decision = await assess(intent, thesis);
    }
    if (!decision.ok) {
      log.emit({
        type: "risk.rejected", symbol: intent.symbol, thesisId: thesis.id,
        message: `${intent.action} rejected by ${decision.rule}: ${decision.detail}${swapRefused ? `; no swap: ${swapRefused}` : ""}`,
        data: {
          rule: decision.rule, detail: decision.detail, action: intent.action, source: intent.source, reason: intent.reason,
          ...(intent.swapFor ? { swapFor: intent.swapFor, swapRefused } : {}),
        },
      });
      return;
    }
    log.emit({
      type: "risk.approved", symbol: intent.symbol, thesisId: thesis.id,
      message: `${intent.action} ${decision.qty} ${intent.symbol}${decision.side === "buy" ? ` limit ${decision.limitPrice}` : ""}`,
      data: { ...decision, action: intent.action, source: intent.source, reason: intent.reason },
    });
    const gate = a.gate();
    const canSubmit = () => a.gate().allowed && (decision.side === "sell" || (a.minutesToClose() ?? -1) >= risk.entryCutoffMinutes);
    const { filledQty } = await executeDecision(deps, { runId, intent, thesis, decision, gate, canSubmit });
    if (decision.side !== "buy") return;
    // Execution is serial. Only settled fills consume capacity, except when simulating a blocked run.
    // An unresolved cancellation throws and stops the batch before any capacity can be reused.
    const qty = gate.allowed ? filledQty : decision.qty;
    if (!qty) return;
    let price = decision.limitPrice;
    if (filledQty > 0) {
      // A follower sells the holding because the main account closed it, not because of this buy.
      const { swapFor: _done, ...followed } = intent;
      filledBuys.push(followed);
      const id = clientOrderId(runId, thesis.id, intent.action === "enter" ? "entry" : "add");
      price = db.select().from(orders).where(eq(orders.clientOrderId, id)).get()?.filledAvgPrice ?? price;
    }
    committedCash += qty * price;
    const name = sectorOf(intent.symbol);
    if (name !== null) committedBySector.set(name, (committedBySector.get(name) ?? 0) + qty * price);
    if (intent.action === "enter") {
      entriesToday++;
      approvedEntries.push({ symbol: intent.symbol, qty, avgEntryPrice: price, marketValue: 0, currentPrice: price, unrealizedPlPct: 0 });
    }
  };

  const sells = a.intents.filter((i) => i.action === "exit" || i.action === "trim");
  const buys = a.intents
    .filter((i) => i.action === "enter" || i.action === "add")
    .map((intent) => ({ intent, confidence: getThesis(db, intent.thesisId)?.current.confidence ?? 0 }))
    .sort((x, y) => y.confidence - x.confidence)
    .map((b) => b.intent);
  // A failed exit must not strand unrelated exits, or let new buys run on uncertain balances.
  const errors: unknown[] = [];
  for (const intent of sells) {
    try {
      await handle(intent);
    } catch (err) {
      errors.push(err);
      log.emit({ type: "order.failed", level: "error", symbol: intent.symbol, thesisId: intent.thesisId, message: String(err), error: err });
    }
  }
  if (errors.length) throw errors[0];
  if (buys.length) [account, positions] = await Promise.all([deps.trading.getAccount(), deps.trading.getPositions()]);
  for (const [index, intent] of buys.entries()) {
    if (index > 0 && a.gate().allowed) {
      // Refresh the loss check without counting the earlier fills twice against the batch's cash budget.
      const latest = await deps.trading.getAccount();
      account = { ...latest, cash: Math.min(account.cash, latest.cash + committedCash) };
    }
    await handle(intent);
  }
  return { filledBuys };
}
