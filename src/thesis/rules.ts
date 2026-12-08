import type { Intent, RunContext } from "../decider/types";
import type { Db } from "../db";
import type { EventLog } from "../log/events";
import { closeThesis, listOpenTheses } from "./store";

/**
 * Rules code applies to theses no matter what the model said: a position at or below its stop is sold,
 * an intraday position is sold at the last tick, and a watched thesis nobody entered is closed after a few days.
 * It reads the theses fresh, because the decider may have just revised or closed some.
 */
export function ruleIntents(ctx: RunContext, db: Db, log: EventLog, opts: { watchTtlTradingDays?: number } = {}): Intent[] {
  const ttl = opts.watchTtlTradingDays ?? 3;
  const intents: Intent[] = [];
  for (const thesis of listOpenTheses(db)) {
    const last = ctx.snapshots[thesis.symbol]?.price.last ?? ctx.positions.find((p) => p.symbol === thesis.symbol)?.currentPrice ?? null;
    if (thesis.status === "active" && last !== null && last <= thesis.current.stopPrice) {
      // The resting stop order should have sold already. It has not when the stop was just moved above the market
      // (the broker refuses such an order) or was never accepted; either way the position has no protection left.
      intents.push({
        thesisId: thesis.id, symbol: thesis.symbol, action: "exit", trimFraction: null,
        reason: `price ${last} is at or below the stop ${thesis.current.stopPrice}`, source: "rule", closeReason: "stop",
      });
    } else if (thesis.status === "active" && thesis.current.horizon === "intraday" && ctx.slot.isLastTick) {
      intents.push({
        thesisId: thesis.id, symbol: thesis.symbol, action: "exit", trimFraction: null,
        reason: "intraday thesis closed at the last tick of the day", source: "rule", closeReason: "intraday_close",
      });
    } else if (thesis.status === "watching") {
      const age = ctx.tradingDaysSince(thesis.createdAt);
      if (age >= ttl) {
        closeThesis(db, thesis.id, "expired", { exitPrice: null, now: ctx.now });
        log.emit({
          type: "thesis.expired", symbol: thesis.symbol, thesisId: thesis.id,
          message: `watched for ${age} trading days without an entry`, data: { tradingDays: age, limit: ttl },
        });
      }
    }
  }
  return intents;
}

/** A rule intent replaces any model intent for the same thesis. */
export function mergeIntents(model: Intent[], rules: Intent[]): Intent[] {
  const ruled = new Set(rules.map((i) => i.thesisId));
  return [...model.filter((i) => !ruled.has(i.thesisId)), ...rules];
}
