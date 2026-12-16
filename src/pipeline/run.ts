import { and, eq, gt, gte } from "drizzle-orm";
import type { Alerts } from "../alerts";
import type { MarketDataClient, NewsClient, Position, TradingClient } from "../alpaca/types";
import type { Config } from "../config";
import type { Db } from "../db";
import { equitySnapshots, events, llmCalls, orders, theses } from "../db/schema";
import { getSetting, setSetting } from "../db/settings";
import { type Decider, type Intent, LLM_FAILURE_EVENTS, LLM_SUCCESS_EVENTS, type RunContext } from "../decider/types";
import { type ExecDeps, type TradeGate, ensureStops, executeDecision } from "../execution/executor";
import { etDate, tradingDaysBetween } from "../lib/time";
import type { Llm } from "../llm/types";
import { type EventLog, type Now, createEventLog } from "../log/events";
import { evaluate } from "../risk/engine";
import { getRisk, investedCapFor } from "../risk/settings";
import type { RunHandler } from "../scheduler/runner";
import { mergeIntents, ruleIntents } from "../thesis/rules";
import { writePostmortems } from "../thesis/postmortem";
import { getThesis, lastReviews, listOpenTheses, reviseThesis } from "../thesis/store";
import { trailingStop } from "../thesis/trailing";
import { discover } from "./discovery";
import { type LivePrice, livePrice } from "./live-price";
import { ingestNews } from "./news";
import { dailySummary } from "./postclose";
import { reconcile } from "./reconcile";
import { buildSnapshots } from "./signals";
import { createUniverse } from "./universe";
import { type SectorSource, loadSectors, refreshSectors } from "../sectors";

export type AppDeps = {
  config: Config;
  db: Db;
  trading: TradingClient;
  marketData: MarketDataClient;
  news: NewsClient;
  llm: Llm;
  alerts: Alerts;
  /** Sector classification for the sector cap. */
  sectors: SectorSource;
  /** Builds the decider for one run, bound to that run's event log. */
  deciderFor: (log: EventLog) => Decider;
  now: Now;
  sleep?: (ms: number) => Promise<void>;
};

const DAY_MS = 86_400_000;
/** How often, and how many times, an old price is read again before the buy is given up for this run. */
const PRICE_RETRY_MS = 5_000;
const PRICE_RETRIES = 2;
const fmtPct = (v: number | null): string => (v === null ? "n/a" : `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`);
/**
 * How far back the post-close run looks for closed theses with no lesson. Wider than one session on purpose: a thesis can
 * close before the open (a watch that expired in the pre-market run), and a post-mortem whose model call failed is retried
 * on the following days.
 */
const POSTMORTEM_LOOKBACK_DAYS = 7;

/** Kill switch and dry run win over everything: under either, not even a stop order is sent. */
function tradeGate(deps: AppDeps, canTrade: boolean, marketOpen: boolean): TradeGate {
  if (getSetting(deps.db, "trading_enabled") === "false") return { allowed: false, reason: "kill_switch" };
  if (deps.config.dryRun) return { allowed: false, reason: "dry_run" };
  if (!canTrade || !marketOpen) return { allowed: false, reason: "run_no_trade" };
  return { allowed: true };
}

/**
 * One run of the fixed pipeline: preflight → reconcile → news → signals → discovery → decide → risk → execute → wrap-up,
 * and after the close the post-mortems and the daily summary.
 * Any broker outage throws and fails the run; the next run's reconcile repairs whatever was left half-done.
 */
export function createRunHandler(deps: AppDeps): RunHandler {
  const { db, config } = deps;
  const universe = createUniverse(deps.trading, deps.now);

  return async ({ id: runId, slot, session }) => {
    const log = createEventLog(db, runId, { now: deps.now });
    const exec: ExecDeps = { db, trading: deps.trading, log, alerts: deps.alerts, now: deps.now, sleep: deps.sleep };
    const now = deps.now();
    // Read once per run, so a change saved from the dashboard applies from the next run and never mid-run.
    const risk = getRisk(db);
    log.emit({ type: "run.started", message: `${slot.kind} run for ${slot.scheduledFor}`, data: { ...slot, session, risk } });

    // 1. Preflight.
    const [clock, account] = await Promise.all([deps.trading.getClock(), deps.trading.getAccount()]);
    const gate = tradeGate(deps, slot.canTrade, clock.isOpen);
    log.emit({
      type: "run.preflight", message: gate.allowed ? "trading allowed" : `no orders this run: ${gate.reason}`,
      data: { gate, marketOpen: clock.isOpen, equity: account.equity, cash: account.cash, lastEquity: account.lastEquity },
    });
    const lossFloor = account.lastEquity * (1 - risk.dailyLossLimitPct);
    if (account.equity <= lossFloor) {
      const day = session?.date ?? etDate(now);
      if (getSetting(db, "loss_limit_alerted_on") !== day) {
        setSetting(db, "loss_limit_alerted_on", day);
        const message = `Equity $${account.equity.toFixed(2)} is ${((1 - account.equity / account.lastEquity) * 100).toFixed(2)}% under the previous close. No new entries today; exits still run.`;
        log.emit({ type: "risk.daily_loss_limit", level: "warn", message, data: { equity: account.equity, lastEquity: account.lastEquity } });
        await deps.alerts.send("Daily loss limit hit", message, 8);
      }
    }

    // 2. Reconcile with the broker.
    await reconcile(exec, runId, gate);

    // 3. News.
    // Stamped with the run's start, like the reviews are: an item stored a few seconds into this run must not look
    // newer than this run's own review, or the next review would be shown it a second time.
    const newItems = await ingestNews({ db, news: deps.news, universe, log, now: () => now }, runId);
    const [names, tradable] = await Promise.all([universe.names(), universe.symbols()]);
    // Once a day; on failure the cached copy stays in use.
    await refreshSectors({ db, source: deps.sectors, log, now: deps.now });
    const sectors = loadSectors(db);
    const sectorOf = (symbol: string): string | null => sectors.get(symbol)?.sector ?? null;
    const companyOf = (symbol: string): string | null => names.get(symbol) ?? null;

    // 4. Signals for every open thesis.
    const openTheses = listOpenTheses(db);
    const refs: Record<string, { priceAtLastReview: number | null; priceAtCatalyst: number | null; enteredAt: string | null }> = {};
    for (const thesis of openTheses) {
      refs[thesis.symbol] = {
        priceAtLastReview: lastReviews(db, thesis.id, 1)[0]?.price ?? null, priceAtCatalyst: thesis.catalystPrice, enteredAt: thesis.enteredAt,
      };
    }
    const { snapshots, market } = await buildSnapshots(deps, openTheses.map((t) => t.symbol), refs, session);
    const investedCap = investedCapFor(risk, market.regime);
    log.emit({
      type: "market.regime", message: `${market.regime}: SPY ${fmtPct(market.spyVsSma50Pct)} vs its 50-day, ${fmtPct(market.spyVsSma200Pct)} vs its 200-day`,
      data: { regime: market.regime, spyVsSma50Pct: market.spyVsSma50Pct, spyVsSma200Pct: market.spyVsSma200Pct, investedCapPct: investedCap * 100 },
    });

    // 5. Discovery. After the close there is nothing to act on until tomorrow's pre-market run.
    const candidates =
      slot.kind === "postclose"
        ? []
        : await discover({ db, llm: deps.llm, log, marketData: deps.marketData, config, now: deps.now }, { runId, newItems, session, market, companyOf, tradable });

    // 6. Decide.
    const calendar = await deps.trading.getCalendar(etDate(new Date(now.getTime() - 14 * DAY_MS)), etDate(now));
    const tradingDaysSince = (iso: string) => tradingDaysBetween(calendar, iso, now.toISOString());
    let positions = await deps.trading.getPositions();
    const investedNow = positions.reduce((sum, p) => sum + p.marketValue, 0);
    const portfolio = {
      equity: account.equity,
      cash: account.cash,
      investedPct: account.equity > 0 ? (investedNow / account.equity) * 100 : 0,
      targetInvestedPct: investedCap * 100,
      regime: market.regime,
      openPositions: positions.filter((p) => p.qty >= 1).length,
      maxOpenPositions: risk.maxOpenPositions,
      maxPositionPct: risk.maxPositionPct * 100,
      maxAdds: risk.maxAdds,
      minConfidence: risk.minConfidence,
      minRewardRisk: risk.minRewardRisk,
    };
    const ctx: RunContext = {
      runId, slot, now, session, account, positions, openTheses, candidates, snapshots, market, tradingDaysSince, companyOf, portfolio,
    };
    const proposed = await deps.deciderFor(log).decide(ctx);
    const intents = mergeIntents(proposed, ruleIntents(ctx, db, log, { watchTtlTradingDays: risk.watchTtlTradingDays }));

    // 6b. Trailing stops: code locks in gains on held positions whatever the model said. Only while the market is open,
    // so a thin pre-market print never moves a stop. The broker orders follow in ensureStops after execution.
    let trailed = 0;
    if (clock.isOpen) {
      const exiting = new Set(intents.filter((i) => i.action === "exit").map((i) => i.thesisId));
      for (const thesis of listOpenTheses(db)) {
        if (exiting.has(thesis.id)) continue;
        const trail = trailingStop(thesis, snapshots[thesis.symbol], risk);
        if (!trail) continue;
        reviseThesis(db, thesis.id, { stopPrice: trail.stopPrice }, runId, now);
        trailed++;
        log.emit({
          type: "stop.trailed", symbol: thesis.symbol, thesisId: thesis.id,
          message: `stop raised ${thesis.current.stopPrice} → ${trail.stopPrice} (${trail.rule}: ${trail.detail})`,
          data: { from: thesis.current.stopPrice, to: trail.stopPrice, rule: trail.rule, last: snapshots[thesis.symbol]?.price.last ?? null },
        });
      }
    }

    // 7. Risk and execution: sells first, so exits never wait behind entries and their cash is visible to the buys.
    // What the model was shown, against which the price right before each buy is compared.
    const decisionPriceOf = (symbol: string): number | null =>
      snapshots[symbol]?.price.last ?? candidates.find((c) => c.symbol === symbol)?.snapshot.price.last ?? null;
    // Read per order, not once for the run: each earlier order can take many seconds to fill. There is no fallback to an
    // older price, and a failed read blocks only this buy.
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const currentPriceOf = async (symbol: string): Promise<LivePrice | null> => {
      try {
        // No order can go out when the gate is closed, so there is nothing to wait for.
        const retries = tradeGate(deps, slot.canTrade, clock.isOpen).allowed ? PRICE_RETRIES : 0;
        for (let attempt = 0; ; attempt++) {
          const evidence = await deps.marketData.getPriceEvidence(symbol);
          if (!evidence.trade && !evidence.quote) return null;
          const live = livePrice(evidence, deps.now(), risk.maxPriceAgeSeconds);
          if (live.price !== null || attempt >= retries) return live;
          await sleep(PRICE_RETRY_MS);
        }
      } catch (err) {
        log.emit({ type: "price.unavailable", level: "warn", symbol, message: err instanceof Error ? err.message : String(err) });
        return null;
      }
    };
    const minutesToClose = session ? (new Date(session.close).getTime() - now.getTime()) / 60_000 : null;
    const sessionOpen = session?.open ?? now.toISOString();
    let entriesToday = db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.role, "entry"), gt(orders.filledQty, 0), gte(orders.submittedAt, sessionOpen)))
      .all().length;
    const stoppedOutRecently = (symbol: string): boolean =>
      db
        .select({ closedAt: theses.closedAt })
        .from(theses)
        .where(and(eq(theses.symbol, symbol), eq(theses.closeReason, "stop")))
        .all()
        // The session the stop fired in does not count: cooldownTradingDays whole sessions must pass after it.
        .some((t) => t.closedAt !== null && tradingDaysSince(t.closedAt) <= risk.cooldownTradingDays);

    let riskAccount = account;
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
      const live = isBuy ? await currentPriceOf(intent.symbol) : null;
      const decision = evaluate({
        intent, thesis, price: live?.price ?? null, stalePrice: live?.stale ?? null, decisionPrice: decisionPriceOf(intent.symbol), account: riskAccount, positions: [...positions, ...approvedEntries], committedCash,
        entriesToday, stoppedOutRecently: stoppedOutRecently(intent.symbol), minutesToClose, settings: risk, regime: market.regime,
        sector: sectorFor(intent.symbol),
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
      // The gate is read again for every order: the model calls above can take minutes, and the kill switch must
      // stop a run that is already under way, not only the next one.
      await executeDecision(exec, { runId, intent, thesis, decision, gate: tradeGate(deps, slot.canTrade, clock.isOpen) });
    };

    const sells = intents.filter((i) => i.action === "exit" || i.action === "trim");
    const buys = intents
      .filter((i) => i.action === "enter" || i.action === "add")
      .map((intent) => ({ intent, confidence: getThesis(db, intent.thesisId)?.current.confidence ?? 0 }))
      .sort((a, b) => b.confidence - a.confidence)
      .map((b) => b.intent);
    for (const intent of sells) await handle(intent);
    if (sells.length && buys.length) {
      [riskAccount, positions] = await Promise.all([deps.trading.getAccount(), deps.trading.getPositions()]);
    }
    for (const intent of buys) await handle(intent);
    if (trailed > 0) await ensureStops(exec, runId, tradeGate(deps, slot.canTrade, clock.isOpen));

    // 8. Wrap-up.
    const [endAccount, endPositions] = await Promise.all([deps.trading.getAccount(), deps.trading.getPositions()]);
    const invested = endPositions.reduce((sum, p) => sum + p.marketValue, 0);
    db.insert(equitySnapshots)
      .values({ runId, ts: now.toISOString(), equity: endAccount.equity, cash: endAccount.cash, invested, spyPrice: market.spyPrice })
      .run();
    if (market.spyPrice !== null && getSetting(db, "benchmark_start") === null) {
      setSetting(db, "benchmark_start", now.toISOString());
      setSetting(db, "benchmark_spy_price", String(market.spyPrice));
      setSetting(db, "benchmark_equity", String(endAccount.equity));
    }

    // 9. After the close: a lesson from each trade that ended, then the day's summary.
    if (slot.kind === "postclose") {
      const since = new Date(now.getTime() - POSTMORTEM_LOOKBACK_DAYS * DAY_MS).toISOString();
      await writePostmortems({ db, llm: deps.llm, log, now: deps.now }, runId, since);
      await dailySummary(
        { db, alerts: deps.alerts, log, now: deps.now },
        { account: endAccount, positions: endPositions, sessionOpenIso: sessionOpen, spyPrice: market.spyPrice }
      );
    }

    // 10. Summary.
    const emitted = db.select({ type: events.type, level: events.level }).from(events).where(eq(events.runId, runId)).all();
    const countOf = (...types: string[]) => emitted.filter((e) => types.includes(e.type)).length;
    const summary = {
      newsInserted: newItems.length,
      candidates: candidates.length,
      reviews: countOf("thesis.reviewed"),
      drafts: countOf("thesis.created"),
      intents: intents.length,
      ordersSubmitted: countOf("order.submitted"),
      rejections: countOf("risk.rejected"),
      llmCalls: db.select({ id: llmCalls.id }).from(llmCalls).where(eq(llmCalls.runId, runId)).all().length,
      llmFailures: countOf(...LLM_FAILURE_EVENTS),
      gate: gate.allowed ? "open" : gate.reason,
      equity: endAccount.equity,
    };
    // One failed call among many is noise. More failures than answers means the model is effectively down, and a run
    // that could not think must not read as healthy.
    const llmAnswers = countOf(...LLM_SUCCESS_EVENTS);
    const modelDown = summary.llmFailures > 0 && summary.llmFailures > llmAnswers;
    const status = emitted.some((e) => e.level === "error") || modelDown ? ("partial" as const) : ("ok" as const);
    log.emit({ type: "run.finished", message: `${status}: ${summary.reviews} reviews, ${summary.drafts} drafts, ${summary.ordersSubmitted} orders`, data: summary });
    return { status, summary };
  };
}
