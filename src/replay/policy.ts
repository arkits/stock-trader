import type { RunContext } from "../decider/types";
import { createFakeLlm } from "../llm/fake";
import { LlmError } from "../llm/types";
import type { RiskSettings } from "../risk/settings";
import type { Frame } from "./archive";

/** Answers archived before swaps existed have no swapFor; they never asked for one. */
export const withSwapField = (answer: unknown): unknown =>
  typeof answer === "object" && answer !== null ? { swapFor: null, ...answer } : answer;

export function recorded(frame: Frame, ctx: RunContext, counts: Record<string, number>) {
  const miss = (reason: string): never => {
    counts[reason] = (counts[reason] ?? 0) + 1;
    throw new LlmError("other", reason);
  };
  return createFakeLlm((req) => {
    const call = frame.calls.find((c) => c.symbol === req.symbol && c.purpose === req.purpose);
    if (!call) return miss("missingCall");
    if (req.purpose === "thesis.review") {
      const t = ctx.openTheses.find((t) => t.id === req.thesisId);
      const old = call.input.thesis;
      if (!old || !t || t.createdAt !== old.createdAt || t.current.catalyst !== old.catalyst) return miss("differentThesis");
      if (old.status !== t.status || old.qty !== t.qty || old.addsUsed !== t.adds) return miss("differentPosition");
    }
    const result = req.schema.safeParse(withSwapField(call.answer));
    if (!result.success) return miss("unusableAnswer");
    return result.data;
  });
}

/** Fixed rule control on exactly the same draft shortlist. Exits use the shared stop and session rules. */
export function momentum(ctx: RunContext, risk: RiskSettings) {
  return createFakeLlm((req) => {
    if (req.purpose === "thesis.review") {
      return { verdict: "keep", action: "none", trimFraction: null, swapFor: null, whatChanged: "", reason: "Hold until stop or close", confidence: 1, revision: null };
    }
    const snap = ctx.snapshots[req.symbol!]!;
    const price = snap.price.last;
    const reason = "Opening-range breakout, ahead of SPY, relative volume at least 1.5";
    if (!price || (snap.vsOpeningRangeHighPct ?? 0) <= 0 || (snap.relToSpyDayPct ?? 0) <= 0 || (snap.volume.relative ?? 0) < 1.5 || !ctx.slot.canTrade) {
      return { decision: "pass", reason, bearCase: "", thesis: null, enterNow: false, swapFor: null };
    }
    const distance = Math.min(risk.maxStopPct, Math.max(risk.minStopPct, (snap.trend.atrPct ?? 3) / 100));
    return {
      decision: "thesis", reason, enterNow: true, swapFor: null, bearCase: "Failed breakout",
      thesis: {
        catalyst: reason, rationale: reason, horizon: "intraday", reviewBy: ctx.session!.date, entryMaxPrice: price * 1.005,
        stopPrice: price * (1 - distance), targetPrice: price * (1 + distance * Math.max(2, risk.minRewardRisk)),
        invalidation: ["Stop hit"], confidence: 1,
      },
    };
  });
}
