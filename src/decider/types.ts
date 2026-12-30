import type { Account, CalendarDay, NewsItem, Position } from "../alpaca/types";
import type { MarketContext, Regime, SignalSnapshot } from "../pipeline/signals";
import type { Slot } from "../scheduler/schedule";
import type { CloseReason, Thesis } from "../thesis/types";

/** A proposal to trade under a thesis. It carries no size: the risk engine decides that, or rejects it. */
export type Intent = {
  thesisId: number;
  symbol: string;
  action: "enter" | "add" | "trim" | "exit";
  trimFraction: number | null;
  reason: string;
  source: "review" | "draft" | "rule";
  closeReason: CloseReason | null;
  /** For an "enter": the held symbol to sell first if, and only if, the account has no room for this buy. */
  swapFor?: string | null;
};

/** A symbol that passed discovery and is worth one drafting call. `company` is its listed name, when known. */
export type Candidate = { symbol: string; company: string | null; news: NewsItem[]; snapshot: SignalSnapshot };

export type RunContext = {
  runId: number;
  slot: Slot;
  now: Date;
  session: CalendarDay | null;
  account: Account;
  positions: Position[];
  openTheses: Thesis[];
  candidates: Candidate[];
  snapshots: Record<string, SignalSnapshot>;
  market: MarketContext;
  tradingDaysSince: (iso: string) => number;
  /** The listed company name of a symbol, or null. The prompts show it so news about a different company is ignored. */
  companyOf: (symbol: string) => string | null;
  /** How much of the account is at work, shown to the model so it knows how much idle cash there is to deploy. */
  portfolio: Portfolio;
  swapMinHoldDays: number;
};

export type Portfolio = {
  equity: number;
  cash: number;
  investedPct: number;
  /** The invested cap in force: lower in a risk-off market. */
  targetInvestedPct: number;
  regime: Regime;
  openPositions: number;
  maxOpenPositions: number;
  maxPositionPct: number;
  maxAdds: number;
  minStopPct: number;
  maxStopPct: number;
  minConfidence: number;
  minRewardRisk: number;
  swapsLeftToday: number;
  swapMinConfidenceGain: number;
};

/** One held position, as shown to the model when it may have to name one to swap out. */
export type Holding = {
  symbol: string;
  catalyst: string;
  horizon: string;
  reviewBy: string;
  confidence: number;
  weightPct: number;
  tradingDaysHeld: number;
  unrealizedPlPct: number;
  toTargetPct: number | null;
  toStopPct: number | null;
  ret5dPct: number | null;
  rsVsSpy20dPct: number | null;
  /** Already being sold in this run, so its slot and cash are on their way. */
  sellingNow: boolean;
  /** Held long enough to be swapped out. */
  swappable: boolean;
};

/**
 * The seam between "what the bot knows" and "what it proposes". The pipeline decider implements it with fixed
 * model calls; an agent with tools (docs/agent-with-tools.md) can implement it later and feed the same risk engine.
 */
export interface Decider {
  decide(ctx: RunContext): Promise<Intent[]>;
}

/** Event types that mean a model call failed. The run summary counts them as `llmFailures`. */
export const LLM_FAILURE_EVENTS = ["triage.failed", "thesis.review_failed", "thesis.draft_failed", "postmortem.failed"] as const;
/** Their counterparts: one per model call that came back usable. */
export const LLM_SUCCESS_EVENTS = ["triage.result", "thesis.reviewed", "thesis.created", "thesis.passed", "thesis.postmortem"] as const;
