import type { Tier } from "../llm/types";

export type Horizon = "intraday" | "days" | "weeks" | "months";
export type CloseReason = "stop" | "thesis_exit" | "invalidated" | "expired" | "intraday_close" | "manual" | "swapped";
export type ThesisStatus = "watching" | "active" | "closed";

/** The part of a thesis the model writes. Each revision stores a full copy as a new version. */
export type ThesisFields = {
  catalyst: string;
  newsIds: number[];
  rationale: string;
  horizon: Horizon;
  /** YYYY-MM-DD */
  reviewBy: string;
  entryMaxPrice: number;
  targetPrice: number;
  stopPrice: number;
  invalidation: string[];
  confidence: number;
};

export type Thesis = {
  id: number;
  symbol: string;
  status: ThesisStatus;
  createdAt: string;
  closedAt: string | null;
  closeReason: CloseReason | null;
  currentVersion: number;
  /** Price when the catalyst headline was first seen. */
  catalystPrice: number | null;
  entryPrice: number | null;
  /** The stop the position was entered with. Later revisions may never go below it. */
  entryStopPrice: number | null;
  enteredAt: string | null;
  qty: number;
  adds: number;
  exitPrice: number | null;
  current: ThesisFields;
};

export type ReviewRecord = {
  thesisId: number;
  runId: number;
  versionReviewed: number;
  tier: Tier;
  price: number | null;
  verdict: "keep" | "revise" | "retire";
  action: "none" | "enter" | "add" | "trim" | "exit";
  trimFraction: number | null;
  whatChanged: string;
  reason: string;
  confidence: number;
  resultingVersion: number | null;
  llmCallId: number;
};

export type Lesson = {
  id: number;
  thesisId: number;
  symbol: string;
  createdAt: string;
  outcome: "win" | "loss" | "flat" | "not_entered" | "unknown";
  returnPct: number | null;
  vsSpyPct: number | null;
  holdingDays: number | null;
  expected: string;
  happened: string;
  lesson: string;
};
