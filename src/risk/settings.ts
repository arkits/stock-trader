import type { Db } from "../db";
import { getSetting, setSetting } from "../db/settings";

export type RiskSettings = {
  maxPositionPct: number;
  riskPerTradePct: number;
  minStopPct: number;
  maxStopPct: number;
  maxOpenPositions: number;
  maxInvestedPct: number;
  maxEntriesPerDay: number;
  dailyLossLimitPct: number;
  minConfidence: number;
  entryCutoffMinutes: number;
  cooldownTradingDays: number;
  watchTtlTradingDays: number;
  entryLimitBufferPct: number;
  /** A buy is blocked when the price has fallen more than this since the model saw it. Small, to allow for a tick of noise. */
  maxEntryDropPct: number;
  /** A buy is blocked when the newest price is older than this: a fall since then would go unseen. */
  maxPriceAgeSeconds: number;
  /** How many times one thesis may be added to after the entry. */
  maxAdds: number;
  /** Chandelier trailing stop: code raises a held stop to the highest close since entry minus this many ATRs. */
  trailAtrMultiple: number;
  /** Once a position is up this many times its initial risk (entry minus entry stop), code raises the stop to the entry. */
  breakevenAtR: number;
  /** The invested cap while SPY is below its 200-day average. The lower of this and maxInvestedPct applies. */
  riskOffInvestedPct: number;
  /** An entry needs its target at least this many times as far above the price as its stop is below it. */
  minRewardRisk: number;
  /** At most this many positions in one sector (from Nasdaq's classification). */
  maxPositionsPerSector: number;
  /** At most this share of equity in one sector. */
  maxSectorPct: number;
  /** When the account is full, at most this many holdings a day may be sold to make room for a better idea. */
  maxSwapsPerDay: number;
  /** A holding cannot be swapped out until it has been held this many trading days. */
  swapMinHoldDays: number;
  /** A swap needs the new thesis's confidence at least this much above the holding's. */
  swapMinConfidenceGain: number;
};

export type RiskOverrides = Partial<RiskSettings>;

/** The limits when nothing is saved. A field the owner has not changed follows these, even when they change later. */
export const RISK_DEFAULTS: RiskSettings = {
  maxPositionPct: 0.05,
  riskPerTradePct: 0.005,
  minStopPct: 0.01,
  maxStopPct: 0.1,
  maxOpenPositions: 8,
  maxInvestedPct: 0.6,
  maxEntriesPerDay: 4,
  dailyLossLimitPct: 0.02,
  minConfidence: 0.6,
  entryCutoffMinutes: 30,
  cooldownTradingDays: 1,
  watchTtlTradingDays: 3,
  entryLimitBufferPct: 0.002,
  maxEntryDropPct: 0.001,
  maxPriceAgeSeconds: 60,
  maxAdds: 1,
  trailAtrMultiple: 3,
  breakevenAtR: 1.5,
  riskOffInvestedPct: 0.3,
  minRewardRisk: 1.5,
  maxPositionsPerSector: 3,
  maxSectorPct: 0.35,
  maxSwapsPerDay: 1,
  swapMinHoldDays: 3,
  swapMinConfidenceGain: 0.1,
};

/** What each limit may be set to: above 0, at most `max`. Anything outside is almost certainly a typo. */
export const RISK_LIMITS: Record<keyof RiskSettings, { max: number; whole?: true }> = {
  maxPositionPct: { max: 1 },
  riskPerTradePct: { max: 0.1 },
  minStopPct: { max: 0.5 },
  maxStopPct: { max: 0.5 },
  maxOpenPositions: { max: 100, whole: true },
  maxInvestedPct: { max: 1 },
  maxEntriesPerDay: { max: 100, whole: true },
  dailyLossLimitPct: { max: 0.5 },
  minConfidence: { max: 1 },
  entryCutoffMinutes: { max: 390, whole: true },
  cooldownTradingDays: { max: 30, whole: true },
  watchTtlTradingDays: { max: 30, whole: true },
  entryLimitBufferPct: { max: 0.05 },
  maxEntryDropPct: { max: 0.1 },
  maxPriceAgeSeconds: { max: 3600, whole: true },
  maxAdds: { max: 10, whole: true },
  trailAtrMultiple: { max: 20 },
  breakevenAtR: { max: 20 },
  riskOffInvestedPct: { max: 1 },
  minRewardRisk: { max: 20 },
  maxPositionsPerSector: { max: 100, whole: true },
  maxSectorPct: { max: 1 },
  maxSwapsPerDay: { max: 10, whole: true },
  swapMinHoldDays: { max: 30, whole: true },
  swapMinConfidenceGain: { max: 1 },
};

const KEY = "risk";
const FIELDS = Object.keys(RISK_DEFAULTS) as (keyof RiskSettings)[];

export class RiskSettingsError extends Error {
  override name = "RiskSettingsError";
}

/** Why `value` is not allowed for `field`, or null when it is. */
function problemWith(field: keyof RiskSettings, value: number): string | null {
  const limit = RISK_LIMITS[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return `${field} must be a number above 0`;
  if (limit.whole && !Number.isInteger(value)) return `${field} must be a whole number`;
  if (value > limit.max) return `${field} ${value} is above the allowed maximum ${limit.max}`;
  return null;
}

/** The saved overrides. Unknown keys and invalid values in the stored row are dropped, so a bad row can never loosen a limit. */
export function readRiskOverrides(db: Db): RiskOverrides {
  const raw = getSetting(db, KEY);
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const out: RiskOverrides = {};
  for (const field of FIELDS) {
    const value = (parsed as Record<string, unknown>)[field];
    if (typeof value === "number" && problemWith(field, value) === null) out[field] = value;
  }
  return out;
}

/** The limits in force: code defaults, then whatever the owner saved. Read at the start of every run. */
export function getRisk(db: Db): RiskSettings {
  return { ...RISK_DEFAULTS, ...readRiskOverrides(db) };
}

/** The invested cap in force for a market regime: lower while SPY is below its 200-day average. */
export function investedCapFor(s: RiskSettings, regime: "risk_on" | "caution" | "risk_off"): number {
  return regime === "risk_off" ? Math.min(s.maxInvestedPct, s.riskOffInvestedPct) : s.maxInvestedPct;
}

/**
 * Replaces the saved overrides with `overrides`. A field left out, or set to its default, follows the code default.
 * Throws RiskSettingsError, saving nothing, when any value or the combination is not allowed. Returns what was saved.
 */
export function saveRiskOverrides(db: Db, overrides: RiskOverrides): RiskOverrides {
  const problems: string[] = [];
  const kept: RiskOverrides = {};
  for (const field of FIELDS) {
    const value = overrides[field];
    if (value === undefined) continue;
    const problem = problemWith(field, value);
    if (problem) problems.push(problem);
    else if (value !== RISK_DEFAULTS[field]) kept[field] = value;
  }
  const merged = { ...RISK_DEFAULTS, ...kept };
  if (problems.length === 0 && merged.minStopPct >= merged.maxStopPct) {
    problems.push(`minStopPct (${merged.minStopPct}) must be below maxStopPct (${merged.maxStopPct})`);
  }
  if (problems.length) throw new RiskSettingsError(problems.join("; "));
  setSetting(db, KEY, JSON.stringify(kept));
  return kept;
}

const envName = (field: keyof RiskSettings) => `RISK_${field.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`;

/**
 * One-time move of RISK_* environment overrides into the database, from when the limits lived in the environment.
 * Does nothing (returns null) once a risk row exists. Otherwise saves the RISK_* values found, even none, and returns them.
 * An invalid value throws naming the variable, so a typo stops the bot at startup instead of trading on a default.
 */
export function importRiskFromEnv(db: Db, env: Record<string, string | undefined>): RiskOverrides | null {
  if (getSetting(db, KEY) !== null) return null;
  const found: RiskOverrides = {};
  for (const field of FIELDS) {
    const raw = env[envName(field)]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    const problem = problemWith(field, value);
    if (problem) throw new Error(`Invalid env ${envName(field)}="${raw}": ${problem}`);
    found[field] = value;
  }
  try {
    saveRiskOverrides(db, found);
  } catch (err) {
    throw new Error(`Invalid RISK_* env: ${err instanceof Error ? err.message : String(err)}`);
  }
  return found;
}
