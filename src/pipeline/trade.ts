import { and, eq, gt, gte } from "drizzle-orm";
import type { Account, Position } from "../alpaca/types";
import { orders, theses } from "../db/schema";
import type { Intent } from "../decider/types";
import { type ExecDeps, type TradeGate, executeDecision } from "../execution/executor";
import { evaluate } from "../risk/engine";
import type { RiskSettings } from "../risk/settings";
import { getThesis } from "../thesis/store";
import type { LivePrice } from "./live-price";
import type { Regime } from "./signals";

/** What is the same for every account in a run. */
export type TradeContext = {
  runId: number;
  regime: Regime;
  /** What the model was shown, against which the price right before each buy is compared. */
  decisionPriceOf: (symbol: string) => number | null;
  priceOf: (symbol: string) => Promise<LivePrice | null>;
  sectorOf: (symbol: string) => string | null;
  tradingDaysSince: (iso: string) => number;
  minutesToClose: number | null;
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
      .where(and(eq(theses.symbol, symbol), eq(theses.closeReason, "stop")))
      .all()
      // The session the stop fired in does not count: cooldownTradingDays whole sessions must pass after it.
      .some((t) => t.closedAt !== null && a.tradingDaysSince(t.closedAt) <= risk.cooldownTradingDays);

  let committedCash = 0;
  const committedBySector = new Map<string, number>();
  const approvedEntries: Position[] = [];
  const sectorFor = (symbol: string) => {
    const name = sectorOf(symbol);
    if (name === null) return null;
    const others = new Set(
      [...positions.filter((p) => p.qty >= 1), ...approvedEntries].filter((p) => p.symbol !== symbol && sectorOf(p.symbol) === name).map((p) => p.symbol)
    );
    const held = positions.filter((p) => sectorOf(p.symbol) === name).reduce((sum, p) => sum + p.marketValue, 0);
    return { name, positions: others.size, exposure: held + (committedBySector.get(name) ?? 0) };
  };
  const handle = async (intent: Intent): Promise<void> => {
    const thesis = getThesis(db, intent.thesisId);
    if (!thesis || thesis.symbol !== intent.symbol) {
      log.emit({ type: "intent.dropped", level: "warn", symbol: intent.symbol, thesisId: intent.thesisId, message: "the intent names a thesis that does not exist for this symbol", data: intent });
      return;
    }
    const isBuy = intent.action === "enter" || intent.action === "add";
    const live = isBuy ? await a.priceOf(intent.symbol) : null;
    const decision = evaluate({
      intent, thesis, price: live?.price ?? null, stalePrice: live?.stale ?? null, decisionPrice: a.decisionPriceOf(intent.symbol), account,
      positions: [...positions, ...approvedEntries], committedCash, entriesToday, stoppedOutRecently: stoppedOutRecently(intent.symbol),
      minutesToClose: a.minutesToClose, settings: risk, regime: a.regime, sector: sectorFor(intent.symbol),
    });
    if (!decision.ok) {
      log.emit({
        type: "risk.rejected", symbol: intent.symbol, thesisId: thesis.id, message: `${intent.action} rejected by ${decision.rule}: ${decision.detail}`,
        data: { rule: decision.rule, detail: decision.detail, action: intent.action, source: intent.source, reason: intent.reason },
      });
      return;
    }
    log.emit({
      type: "risk.approved", symbol: intent.symbol, thesisId: thesis.id,
      message: `${intent.action} ${decision.qty} ${intent.symbol}${decision.side === "buy" ? ` limit ${decision.limitPrice}` : ""}`,
      data: { ...decision, action: intent.action, source: intent.source, reason: intent.reason },
    });
    if (decision.side === "buy") {
      // Reserve before sending: the account figures above are from the start of the run.
      committedCash += decision.qty * decision.limitPrice;
      const name = sectorOf(intent.symbol);
      if (name !== null) committedBySector.set(name, (committedBySector.get(name) ?? 0) + decision.qty * decision.limitPrice);
      if (intent.action === "enter") {
        entriesToday++;
        approvedEntries.push({ symbol: intent.symbol, qty: decision.qty, avgEntryPrice: decision.limitPrice, marketValue: 0, currentPrice: decision.limitPrice, unrealizedPlPct: 0 });
      }
    }
    // The gate is read again for every order: the model calls before this can take minutes, and the kill switch must
    // stop a run that is already under way, not only the next one.
    const { filledQty } = await executeDecision(deps, { runId, intent, thesis, decision, gate: a.gate() });
    if (isBuy && filledQty > 0) filledBuys.push(intent);
  };

  const sells = a.intents.filter((i) => i.action === "exit" || i.action === "trim");
  const buys = a.intents
    .filter((i) => i.action === "enter" || i.action === "add")
    .map((intent) => ({ intent, confidence: getThesis(db, intent.thesisId)?.current.confidence ?? 0 }))
    .sort((x, y) => y.confidence - x.confidence)
    .map((b) => b.intent);
  for (const intent of sells) await handle(intent);
  if (sells.length && buys.length) [account, positions] = await Promise.all([deps.trading.getAccount(), deps.trading.getPositions()]);
  for (const intent of buys) await handle(intent);
  return { filledBuys };
}
