import type { Account, Position } from "../alpaca/types";
import { type RiskSettings, investedCapFor } from "./settings";
import type { Regime } from "../pipeline/signals";
import type { Intent } from "../decider/types";
import { floorPrice, roundPrice } from "../lib/price";
import type { Thesis } from "../thesis/types";

export type RuleName =
  | "thesis_state"
  | "no_price"
  | "price_stale"
  | "price_dropped"
  | "no_position"
  | "daily_loss_limit"
  | "entry_cutoff"
  | "max_entries_per_day"
  | "max_open_positions"
  | "cooldown"
  | "min_confidence"
  | "stop_invalid"
  | "price_above_entry_max"
  | "max_invested"
  | "insufficient_cash"
  | "zero_size"
  | "add_limit"
  | "reward_risk"
  | "sector_cap";

export type RiskInput = {
  intent: Intent;
  thesis: Thesis;
  /** Latest price of the symbol, read right before the order. Only buys need it. */
  price: number | null;
  /** Set when a price exists but is too old to trust: why. */
  stalePrice?: string | null;
  /** The price the model was shown when it decided. Only buys need it. */
  decisionPrice: number | null;
  account: Account;
  positions: Position[];
  /** Cost of buys already approved earlier in this run. */
  committedCash: number;
  /** Entries filled since today's open. */
  entriesToday: number;
  /** A thesis on this symbol was stopped or swapped out within the cooldown. */
  stoppedOutRecently: boolean;
  minutesToClose: number | null;
  dailyLossHalted?: boolean;
  settings: RiskSettings;
  /** The market regime. Risk-off lowers the invested cap. Defaults to risk_on. */
  regime?: Regime;
  /**
   * The symbol's sector and what the account already has in it: `positions` counts other symbols held or approved earlier
   * in this run, `exposure` is the market value held plus cash committed this run, this symbol's own holding included.
   * Null when the sector is unknown: no sector cap applies.
   */
  sector?: { name: string; positions: number; exposure: number } | null;
};

export type RiskDecision =
  | { ok: true; side: "buy"; qty: number; limitPrice: number }
  | { ok: true; side: "sell"; qty: number; isFullExit: boolean }
  | { ok: false; rule: RuleName; detail: string };

const EPS = 1e-9;
export const atDailyLimit = (account: Account, settings: RiskSettings): boolean =>
  account.equity <= account.lastEquity * (1 - settings.dailyLossLimitPct) + EPS;
const reject = (rule: RuleName, detail: string): RiskDecision => ({ ok: false, rule, detail });
const usd = (n: number): string => `$${n.toFixed(2)}`;

/**
 * Turns a proposal into a sized order or a rejection naming the rule that stopped it.
 * Pure: everything it needs is in the input. The model never chooses size; this function does.
 */
export function evaluate(input: RiskInput): RiskDecision {
  const { intent, thesis, account, settings: s } = input;
  const held = Math.floor(input.positions.find((p) => p.symbol === intent.symbol)?.qty ?? 0);

  const wantsStatus = intent.action === "enter" ? "watching" : "active";
  if (thesis.status !== wantsStatus) {
    return reject("thesis_state", `${intent.action} needs a ${wantsStatus} thesis, this one is ${thesis.status}`);
  }

  // Sells only need something to sell. Nothing here may stand between the bot and getting out.
  if (intent.action === "exit" || intent.action === "trim") {
    if (held < 1) return reject("no_position", `no whole share of ${intent.symbol} is held`);
    if (intent.action === "exit") return { ok: true, side: "sell", qty: held, isFullExit: true };
    const qty = Math.max(1, Math.floor(held * (intent.trimFraction ?? 0)));
    return qty >= held ? { ok: true, side: "sell", qty: held, isFullExit: true } : { ok: true, side: "sell", qty, isFullExit: false };
  }

  const isEnter = intent.action === "enter";
  if (input.stalePrice) return reject("price_stale", input.stalePrice);
  const price = input.price;
  if (price === null || !(price > 0)) return reject("no_price", `no current price for ${intent.symbol}`);
  // Deciding takes the model up to a minute or more. A stock that fell meanwhile is not the setup it approved.
  const seen = input.decisionPrice;
  if (seen === null || !(seen > 0)) return reject("no_price", `no record of the price ${intent.symbol} was decided at`);
  if (price < seen * (1 - s.maxEntryDropPct) - EPS) {
    return reject("price_dropped", `${usd(price)} is ${((1 - price / seen) * 100).toFixed(2)}% below the ${usd(seen)} it was decided at, the limit is ${+(s.maxEntryDropPct * 100).toPrecision(10)}%`);
  }

  const lossFloor = account.lastEquity * (1 - s.dailyLossLimitPct);
  if (input.dailyLossHalted) return reject("daily_loss_limit", "the daily loss limit was already reached this session");
  if (atDailyLimit(account, s)) {
    return reject("daily_loss_limit", `equity ${usd(account.equity)} is at or below ${usd(lossFloor)}, ${s.dailyLossLimitPct * 100}% under the previous close`);
  }
  if (input.minutesToClose === null || input.minutesToClose < s.entryCutoffMinutes) {
    return reject("entry_cutoff", `${input.minutesToClose ?? "unknown"} minutes to the close, entries stop at ${s.entryCutoffMinutes}`);
  }
  if (isEnter && input.entriesToday >= s.maxEntriesPerDay) {
    return reject("max_entries_per_day", `${input.entriesToday} entries today, the limit is ${s.maxEntriesPerDay}`);
  }
  const openPositions = input.positions.filter((p) => p.qty >= 1).length;
  if (isEnter && openPositions >= s.maxOpenPositions) {
    return reject("max_open_positions", `${openPositions} positions open, the limit is ${s.maxOpenPositions}`);
  }
  if (isEnter && input.stoppedOutRecently) {
    return reject("cooldown", `${intent.symbol} was stopped or swapped out within ${s.cooldownTradingDays} trading day(s)`);
  }
  const { confidence, entryMaxPrice } = thesis.current;
  const stopPrice = roundPrice(thesis.current.stopPrice);
  if (confidence < s.minConfidence) return reject("min_confidence", `confidence ${confidence} is below ${s.minConfidence}`);
  if (!isEnter && thesis.adds >= s.maxAdds) return reject("add_limit", `this thesis has been added to ${thesis.adds} time(s), the limit is ${s.maxAdds}`);
  if (price > entryMaxPrice + EPS) return reject("price_above_entry_max", `price ${usd(price)} is above the thesis maximum ${usd(entryMaxPrice)}`);

  const lowestStop = price * (1 - s.maxStopPct);
  const highestStop = price * (1 - s.minStopPct);
  if (stopPrice < lowestStop - EPS || stopPrice > highestStop + EPS) {
    return reject("stop_invalid", `stop ${stopPrice} must be between ${usd(lowestStop)} and ${usd(highestStop)} for a price of ${usd(price)}`);
  }

  if (isEnter) {
    const reward = thesis.current.targetPrice - price;
    const riskPerShare = price - stopPrice;
    if (reward < s.minRewardRisk * riskPerShare - EPS) {
      return reject(
        "reward_risk",
        `target ${usd(thesis.current.targetPrice)} is ${(reward / riskPerShare).toFixed(2)}x the risk to the stop from ${usd(price)}, entries need ${s.minRewardRisk}x`
      );
    }
  }

  // Keep the buffer only where the worst permitted fill still meets the stop and reward limits.
  const rewardCeiling = isEnter ? (thesis.current.targetPrice + s.minRewardRisk * stopPrice) / (1 + s.minRewardRisk) : Infinity;
  const limitPrice = Math.min(
    roundPrice(price * (1 + s.entryLimitBufferPct)),
    floorPrice(Math.min(entryMaxPrice, stopPrice / (1 - s.maxStopPct), rewardCeiling))
  );
  if (stopPrice <= 0 || limitPrice <= stopPrice || stopPrice > limitPrice * (1 - s.minStopPct) + EPS) {
    return reject("stop_invalid", `stop ${stopPrice} is too close to the rounded limit ${limitPrice}`);
  }
  const byPosition = Math.floor((account.equity * s.maxPositionPct) / limitPrice + EPS);
  const byRisk = Math.floor((account.equity * s.riskPerTradePct) / (limitPrice - stopPrice) + EPS);
  const target = Math.min(byPosition, byRisk) - (isEnter ? 0 : held);

  const invested = input.positions.reduce((sum, p) => sum + p.marketValue, 0);
  const regime = input.regime ?? "risk_on";
  const cap = investedCapFor(s, regime);
  const headroom = Math.floor((account.equity * cap - invested - input.committedCash) / limitPrice + EPS);
  if (headroom <= 0) {
    const why = cap < s.maxInvestedPct ? ` (${regime}: SPY is below its 200-day average)` : "";
    return reject("max_invested", `${usd(invested + input.committedCash)} invested or committed, the limit is ${usd(account.equity * cap)}${why}`);
  }
  let sectorRoom = Number.POSITIVE_INFINITY;
  if (input.sector) {
    const { name, positions: inSector, exposure } = input.sector;
    if (isEnter && inSector >= s.maxPositionsPerSector) {
      return reject("sector_cap", `${inSector} positions already in ${name}, the limit is ${s.maxPositionsPerSector}`);
    }
    sectorRoom = Math.floor((account.equity * s.maxSectorPct - exposure) / limitPrice + EPS);
    if (sectorRoom <= 0) {
      return reject("sector_cap", `${usd(exposure)} already in ${name}, the limit is ${usd(account.equity * s.maxSectorPct)}`);
    }
  }
  const affordable = Math.floor((account.cash - input.committedCash) / limitPrice + EPS);
  if (affordable <= 0) {
    return reject("insufficient_cash", `${usd(account.cash - input.committedCash)} of cash left, one share costs ${usd(limitPrice)}`);
  }
  const qty = Math.min(target, headroom, affordable, sectorRoom);
  if (qty <= 0) {
    return reject("zero_size", `position limit allows ${byPosition} shares and risk limit ${byRisk}${isEnter ? "" : `, ${held} already held`}`);
  }
  return { ok: true, side: "buy", qty, limitPrice };
}
