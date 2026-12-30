import { type Db, openDb } from "../db";
import type { DraftCooldown } from "../decider/draft-cooldown";
import { createPipelineDecider } from "../decider/pipeline-decider";
import type { RunContext } from "../decider/types";
import { ensureStops, type TradeGate } from "../execution/executor";
import { tradingDaysBetween } from "../lib/time";
import type { Llm } from "../llm/types";
import type { EventLog, Now } from "../log/events";
import { applyRules, portfolioFor } from "../pipeline/decision";
import { reconcile } from "../pipeline/reconcile";
import { checkDailyLoss, executeIntents } from "../pipeline/trade";
import { getRisk, RISK_DEFAULTS, type RiskOverrides, saveRiskOverrides } from "../risk/settings";
import { swapsSince } from "../thesis/store";
import type { Archive, Fill } from "./archive";
import { type Execution, minute, replayBroker, round } from "./broker";
import { inputs } from "./frame";
import { matchedSpy } from "./ledger";
import { momentum, recorded } from "./policy";

export type Options = Execution & {
  risk?: RiskOverrides;
  excludeAnalyst?: boolean;
  cooldown?: DraftCooldown;
  feeBps?: number;
} & (
  | { mode: "recorded" | "momentum" }
  | { mode: "fresh"; model: (db: Db, now: Now) => Llm; maxCalls: number }
);

/** No application bootstrap, broker URLs, scheduler, mirrors, alerts or persistent database. */
export async function replay(archive: Archive, opts: Options) {
  if (archive.version !== 1 || !archive.frames.length || !(archive.cash > 0)) throw new Error("Expected a v1 replay archive");
  for (const name of Object.keys(opts.risk ?? {})) if (!Object.hasOwn(RISK_DEFAULTS, name)) throw new Error(`Unknown risk setting ${name}`);
  for (const bps of [opts.feeBps, opts.slippageBps]) {
    if (bps !== undefined && (!Number.isFinite(bps) || bps < 0 || bps >= 10_000)) throw new Error("Invalid basis points");
  }
  if (opts.mode === "fresh" && (!Number.isSafeInteger(opts.maxCalls) || opts.maxCalls < 1)) throw new Error("Fresh mode requires a positive --max-calls");
  const db = openDb(":memory:");
  try {
    return await simulate(db, archive, opts);
  } finally {
    db.$client.close();
  }
}

async function simulate(db: Db, archive: Archive, opts: Options) {
  const broker = replayBroker(archive, opts);
  const { state, trading, advance, latest } = broker;
  const now = () => new Date(state.clock.now);
  const calendar = [...new Map(archive.frames.map((f) => [f.session.date, f.session])).values()];
  const divergences: Record<string, number> = {};
  const rejected: Record<string, number> = {};
  const counts: Record<string, number> = {};
  const flags: Record<string, number> = {};
  const log: EventLog = {
    emit(e) {
      counts[e.type] = (counts[e.type] ?? 0) + 1;
      if (e.type === "risk.rejected") {
        const { rule } = e.data as { rule: string };
        rejected[rule] = (rejected[rule] ?? 0) + 1;
      }
      if (e.type === "draft.would_skip") {
        const { decision } = e.data as { decision: string };
        flags[decision] = (flags[decision] ?? 0) + 1;
      }
      if (e.level === "error") throw new Error(`Replay failed at ${state.clock.now}: ${e.message}`);
    },
  };
  const exec = { db, trading, now, log, alerts: { async send() {} }, sleep: async () => {} };
  let calls = 0;
  let cost = 0;
  let excluded = 0;
  let previous = "";
  let lastTime = 0;
  const fresh = opts.mode === "fresh" ? opts.model(db, now) : null;
  for (const frame of archive.frames) {
    const { session, slot, id: runId } = frame;
    const { date } = session;
    const start = Date.parse(frame.at);
    const open = Date.parse(session.open);
    const close = Date.parse(session.close);
    const decision = Math.ceil(Date.parse(frame.decisionAt) / minute) * minute;
    if (!(start >= lastTime && decision >= start && close > open)) throw new Error(`Out-of-order frame ${runId}`);
    if (date !== previous) {
      if (previous) advance(Date.parse(calendar.find((d) => d.date === previous)!.close));
      state.account.lastEquity = state.account.equity;
      previous = date;
    }
    advance(start);
    saveRiskOverrides(db, { ...frame.risk, ...opts.risk });
    const risk = getRisk(db);
    const inSession = () => now().getTime() >= open && now().getTime() < close;
    const gate = (): TradeGate => !frame.enabled ? { allowed: false, reason: "dry_run" }
      : slot.canTrade && inSession() ? { allowed: true } : { allowed: false, reason: "run_no_trade" };
    const account = await trading.getAccount();
    if (inSession()) await checkDailyLoss(exec, date, account, risk);
    await reconcile(exec, runId, gate());
    const positions = await trading.getPositions();
    const evidence = inputs(db, archive, frame, !!opts.excludeAnalyst);
    excluded += evidence.excluded;
    const { market, snapshots } = evidence;
    const tradingDaysSince = (iso: string) => tradingDaysBetween(calendar, iso, frame.at);
    const ctx: RunContext = {
      ...evidence, runId, session, slot, account, positions, tradingDaysSince,
      portfolio: portfolioFor({ account, positions, market }, risk, swapsSince(db, session.open)),
      swapMinHoldDays: risk.swapMinHoldDays,
    };
    const policy = fresh ?? (opts.mode === "momentum" ? momentum(ctx, risk) : recorded(frame, ctx, divergences));
    if (opts.mode === "fresh" && calls + ctx.openTheses.length + ctx.candidates.length > opts.maxCalls) {
      throw new Error(`Model budget reached before run ${runId} after ${calls} calls. No partial performance reported.`);
    }
    const llm: Llm = {
      async generate(req, id) {
        calls++;
        const result = await policy.generate(req, id);
        cost += result.usage.costUsd ?? 0;
        return result;
      },
    };
    const proposed = await createPipelineDecider({ db, log, llm, cooldown: opts.cooldown }).decide(ctx);
    advance(decision);
    lastTime = decision;
    // A resting stop can fill while a decision is being made.
    await reconcile(exec, runId, gate());
    const intents = applyRules(ctx, proposed, db, log, risk, inSession());
    await executeIntents(exec, {
      runId, intents, account: await trading.getAccount(), positions: await trading.getPositions(), risk, gate, date,
      sessionOpen: session.open, inSession, minutesToClose: () => (close - now().getTime()) / minute,
      decisionPriceOf: (s) => snapshots[s]?.price.last ?? null, sectorOf: (s) => archive.sectors[s] ?? null,
      regime: market.regime, tradingDaysSince,
      priceOf: async (symbol) => {
        const bar = latest.get(symbol);
        return bar && decision - (Date.parse(bar.t) + minute) <= risk.maxPriceAgeSeconds * 1000
          ? { price: bar.c } : { price: null, stale: "No recent completed minute" };
      },
    });
    await ensureStops(exec, runId, gate());
    if (inSession()) await checkDailyLoss(exec, date, await trading.getAccount(), risk);
  }
  advance(Math.max(lastTime, Date.parse(calendar.at(-1)!.close)));
  const fills: Fill[] = state.orders.filter((o) => o.filledQty > 0).map((o) => ({
    at: o.filledAt!, symbol: o.symbol, side: o.side, qty: o.filledQty, price: o.filledAvgPrice!,
  })).sort((a, b) => a.at.localeCompare(b.at));
  const turnover = fills.reduce((v, f) => v + f.price * f.qty, 0);
  const fees = turnover * (opts.feeBps ?? 0) / 10_000;
  const gross = state.account.equity - archive.cash;
  return {
    mode: opts.mode, runs: archive.frames.length, fills: fills.length, open: state.positions.length,
    grossPnl: round(gross), estimatedFees: round(fees), netPnl: round(gross - fees), netReturnPct: round(100 * (gross - fees) / archive.cash),
    matchedSpyPnl: matchedSpy(archive, fills), turnoverUsd: round(turnover), ...broker.stats(),
    decisions: calls, modelCalls: fresh ? calls : 0, reportedCostUsd: round(cost), excluded, divergences, rejected,
    failedReviews: counts["thesis.review_failed"] ?? 0, failedDrafts: counts["thesis.draft_failed"] ?? 0,
    wouldSkip: flags, skipped: counts["draft.skipped"] ?? 0, stopsRaised: counts["stop.trailed"] ?? 0,
  };
}
