import type { Bar, CalendarDay, NewsItem } from "../alpaca/types";
import type { MarketContext, SignalSnapshot } from "../pipeline/signals";
import type { RiskOverrides } from "../risk/settings";
import type { Slot } from "../scheduler/schedule";

export type Call = {
  symbol: string;
  purpose: "thesis.review" | "thesis.draft";
  input: {
    now: string;
    snapshot: SignalSnapshot | null;
    market: MarketContext;
    news: Omit<NewsItem, "symbols" | "url">[];
    company?: string | null;
    thesis?: { company: string | null; status: string; createdAt: string; qty: number; addsUsed: number; catalyst: string };
  };
  answer: unknown;
  id?: number;
  costUsd?: number | null;
};

export type Frame = {
  id: number;
  at: string;
  decisionAt: string;
  slot: Slot;
  session: CalendarDay;
  risk: RiskOverrides;
  calls: Call[];
  enabled: boolean;
  capacity?: { openPositions: number; maxOpenPositions: number; saleProposed: boolean };
};

export type Fill = { at: string; symbol: string; side: "buy" | "sell"; qty: number; price: number };
export type Archive = {
  version: 1;
  cash: number;
  frames: Frame[];
  sectors: Record<string, string>;
  minutes: Record<string, Bar[]>;
  daily: Record<string, Bar[]>;
  benchmark?: Bar[];
  ledger?: { fills: Fill[]; fees: number; endEquity: number };
};
