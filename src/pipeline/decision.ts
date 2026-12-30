import type { Db } from "../db";
import type { Intent, Portfolio, RunContext } from "../decider/types";
import type { EventLog } from "../log/events";
import { investedCapFor, type RiskSettings } from "../risk/settings";
import { mergeIntents, ruleIntents } from "../thesis/rules";
import { listOpenTheses, reviseThesis } from "../thesis/store";
import { trailingStop } from "../thesis/trailing";

export function portfolioFor({ account, positions, market }: Pick<RunContext, "account" | "positions" | "market">, risk: RiskSettings, swapsToday: number): Portfolio {
  const investedNow = positions.reduce((sum, p) => sum + p.marketValue, 0);
  return {
    equity: account.equity,
    cash: account.cash,
    investedPct: account.equity > 0 ? (investedNow / account.equity) * 100 : 0,
    targetInvestedPct: investedCapFor(risk, market.regime) * 100,
    regime: market.regime,
    openPositions: positions.filter((p) => p.qty >= 1).length,
    maxOpenPositions: risk.maxOpenPositions,
    maxPositionPct: risk.maxPositionPct * 100,
    maxAdds: risk.maxAdds,
    minConfidence: risk.minConfidence,
    minStopPct: risk.minStopPct * 100, maxStopPct: risk.maxStopPct * 100,
    minRewardRisk: risk.minRewardRisk,
    swapsLeftToday: Math.max(0, risk.maxSwapsPerDay - swapsToday), swapMinConfidenceGain: risk.swapMinConfidenceGain,
  };
}

export function applyRules(ctx: RunContext, proposed: Intent[], db: Db, log: EventLog, risk: RiskSettings, inSession: boolean): Intent[] {
  const { snapshots, runId, now } = ctx;
  const intents = mergeIntents(proposed, ruleIntents(ctx, db, log, { watchTtlTradingDays: risk.watchTtlTradingDays }));

  // 6b. Trailing stops: code locks in gains on held positions whatever the model said. Only while the market is open,
  // so a thin pre-market print never moves a stop. The broker orders follow in ensureStops after execution.
  if (inSession) {
    const exiting = new Set(intents.filter((i) => i.action === "exit").map((i) => i.thesisId));
    for (const thesis of listOpenTheses(db)) {
      if (exiting.has(thesis.id)) continue;
      const trail = trailingStop(thesis, snapshots[thesis.symbol], risk);
      if (!trail) continue;
      reviseThesis(db, thesis.id, { stopPrice: trail.stopPrice }, runId, now);
      log.emit({
        type: "stop.trailed", symbol: thesis.symbol, thesisId: thesis.id,
        message: `stop raised ${thesis.current.stopPrice} → ${trail.stopPrice} (${trail.rule}: ${trail.detail})`,
        data: { from: thesis.current.stopPrice, to: trail.stopPrice, rule: trail.rule, last: snapshots[thesis.symbol]?.price.last ?? null },
      });
    }
  }
  return intents;
}
