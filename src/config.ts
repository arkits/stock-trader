import { z } from "zod";

export const PAPER_URL = "https://paper-api.alpaca.markets";

export type ProviderName = "openrouter" | "claude-sdk";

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
  /** How many times one thesis may be added to after the entry. */
  maxAdds: number;
};

export type Config = {
  alpaca: { keyId: string; secretKey: string; baseUrl: string };
  dataDir: string;
  port: number;
  loopIntervalMinutes: number;
  /** Minutes added to every tick time, to land just after the news feed's bursts. Below the loop interval. */
  tickOffsetMinutes: number;
  dryRun: boolean;
  llm: {
    provider: ProviderName;
    fallbackProvider: ProviderName | null;
    openRouterApiKey: string | null;
    claudeOauthToken: string | null;
    models: Record<ProviderName, { cheap: string; strong: string } | null>;
  };
  risk: RiskSettings;
  discovery: {
    minPrice: number;
    minAvgDollarVolume: number;
    maxTriageCandidates: number;
    maxDraftsPerRun: number;
    maxWatching: number;
    /** Also screen today's top gainers and most-traded stocks, not only symbols with fresh news. */
    scanMarket: boolean;
    excludeSymbols: string[];
  };
  gotify: { url: string | null; token: string | null };
  dashboardPassword: string | null;
};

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
  maxAdds: 1,
};

/** What each RISK_* override may be set to. Anything outside is almost certainly a typo, so startup refuses it. */
const RISK_LIMITS: Record<keyof RiskSettings, { max: number; whole?: true }> = {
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
  maxAdds: { max: 10, whole: true },
};

type Env = Record<string, string | undefined>;

const blankToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const str = z.preprocess(blankToUndefined, z.string().trim().optional());
const provider = z.preprocess(blankToUndefined, z.enum(["openrouter", "claude-sdk"]).optional());

const EnvSchema = z.object({
  APCA_API_KEY_ID: str,
  APCA_API_SECRET_KEY: str,
  APCA_API_BASE_URL: str,
  DATA_DIR: str,
  PORT: str,
  LOOP_INTERVAL_MINUTES: str,
  TICK_OFFSET_MINUTES: str,
  DISCOVERY_SCAN_MARKET: str,
  DRY_RUN: str,
  LLM_PROVIDER: provider,
  LLM_FALLBACK_PROVIDER: provider,
  OPENROUTER_API_KEY: str,
  OPENROUTER_MODEL_CHEAP: str,
  OPENROUTER_MODEL_STRONG: str,
  CLAUDE_CODE_OAUTH_TOKEN: str,
  CLAUDE_MODEL_CHEAP: str,
  CLAUDE_MODEL_STRONG: str,
  ANTHROPIC_API_KEY: str,
  GOTIFY_SERVER_URL: str,
  GOTIFY_APP_TOKEN: str,
  DASHBOARD_PASSWORD: str,
  EXCLUDE_SYMBOLS: str,
});

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Missing env: ${name}`);
  return value;
}

function positiveNumber(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid env ${name}: expected a positive number, got "${value}"`);
  return n;
}

/**
 * Alpaca's news feed (fiscal.ai) publishes in bursts at :01-:05 and :31-:35. With the default 15-minute loop, an offset
 * of 6 puts ticks at :06, :21, :36 and :51, so two of every four ticks see headlines a few minutes old instead of 14.
 */
const DEFAULT_TICK_OFFSET_MIN = 6;

const toUpperSnake = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();

export function loadConfig(env: Env = process.env): Config {
  const e = EnvSchema.parse(env);

  const baseUrl = (e.APCA_API_BASE_URL ?? PAPER_URL).replace(/\/+$/, "");
  if (baseUrl !== PAPER_URL) {
    throw new Error(`APCA_API_BASE_URL must be the paper URL ${PAPER_URL}; this bot only trades on paper.`);
  }

  const llmProvider: ProviderName = e.LLM_PROVIDER ?? "claude-sdk";
  const fallbackProvider: ProviderName | null = e.LLM_FALLBACK_PROVIDER ?? null;
  if (fallbackProvider === llmProvider) {
    throw new Error("LLM_FALLBACK_PROVIDER must differ from LLM_PROVIDER");
  }
  const inUse = new Set<ProviderName>(fallbackProvider ? [llmProvider, fallbackProvider] : [llmProvider]);

  const models: Config["llm"]["models"] = { openrouter: null, "claude-sdk": null };
  if (inUse.has("claude-sdk")) {
    required(e.CLAUDE_CODE_OAUTH_TOKEN, "CLAUDE_CODE_OAUTH_TOKEN");
    if (e.ANTHROPIC_API_KEY) {
      throw new Error(
        "ANTHROPIC_API_KEY is set; it outranks CLAUDE_CODE_OAUTH_TOKEN and would bill an API account. Unset it."
      );
    }
    models["claude-sdk"] = {
      cheap: e.CLAUDE_MODEL_CHEAP ?? "claude-haiku-5-5",
      strong: e.CLAUDE_MODEL_STRONG ?? "claude-opus-5-5",
    };
  }
  if (inUse.has("openrouter")) {
    required(e.OPENROUTER_API_KEY, "OPENROUTER_API_KEY");
    models.openrouter = {
      cheap: required(e.OPENROUTER_MODEL_CHEAP, "OPENROUTER_MODEL_CHEAP"),
      strong: required(e.OPENROUTER_MODEL_STRONG, "OPENROUTER_MODEL_STRONG"),
    };
  }

  const loopIntervalMinutes = positiveNumber(e.LOOP_INTERVAL_MINUTES, 15, "LOOP_INTERVAL_MINUTES");
  // 0 is allowed here, so this one does not go through positiveNumber.
  const tickOffsetMinutes = e.TICK_OFFSET_MINUTES === undefined ? DEFAULT_TICK_OFFSET_MIN : Number(e.TICK_OFFSET_MINUTES);
  if (!Number.isInteger(tickOffsetMinutes) || tickOffsetMinutes < 0 || tickOffsetMinutes >= loopIntervalMinutes) {
    throw new Error(`Invalid env TICK_OFFSET_MINUTES: expected a whole number from 0 to below the loop interval (${loopIntervalMinutes}), got "${e.TICK_OFFSET_MINUTES}"`);
  }

  const risk = { ...RISK_DEFAULTS };
  for (const key of Object.keys(RISK_DEFAULTS) as (keyof RiskSettings)[]) {
    const name = `RISK_${toUpperSnake(key)}`;
    const value = positiveNumber(blankToUndefined(env[name]) as string | undefined, RISK_DEFAULTS[key], name);
    const limit = RISK_LIMITS[key];
    if (limit.whole && !Number.isInteger(value)) throw new Error(`Invalid env ${name}: expected a whole number, got "${env[name]}"`);
    if (value > limit.max) throw new Error(`Invalid env ${name}: ${value} is above the allowed maximum ${limit.max}`);
    risk[key] = value;
  }
  if (risk.minStopPct >= risk.maxStopPct) {
    throw new Error(`Invalid env RISK_MIN_STOP_PCT: ${risk.minStopPct} must be below RISK_MAX_STOP_PCT (${risk.maxStopPct})`);
  }

  return {
    alpaca: {
      keyId: required(e.APCA_API_KEY_ID, "APCA_API_KEY_ID"),
      secretKey: required(e.APCA_API_SECRET_KEY, "APCA_API_SECRET_KEY"),
      baseUrl,
    },
    dataDir: e.DATA_DIR ?? "data",
    port: positiveNumber(e.PORT, 4108, "PORT"),
    loopIntervalMinutes,
    tickOffsetMinutes,
    dryRun: (e.DRY_RUN ?? "true").toLowerCase() !== "false",
    llm: {
      provider: llmProvider,
      fallbackProvider,
      openRouterApiKey: e.OPENROUTER_API_KEY ?? null,
      claudeOauthToken: e.CLAUDE_CODE_OAUTH_TOKEN ?? null,
      models,
    },
    risk,
    discovery: {
      minPrice: 5,
      minAvgDollarVolume: 20_000_000,
      maxTriageCandidates: 15,
      maxDraftsPerRun: 4,
      maxWatching: 15,
      scanMarket: (e.DISCOVERY_SCAN_MARKET ?? "true").toLowerCase() !== "false",
      excludeSymbols: (e.EXCLUDE_SYMBOLS ?? "")
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean),
    },
    gotify: {
      url: e.GOTIFY_SERVER_URL ? e.GOTIFY_SERVER_URL.replace(/\/+$/, "") : null,
      token: e.GOTIFY_APP_TOKEN ?? null,
    },
    dashboardPassword: e.DASHBOARD_PASSWORD ?? null,
  };
}
