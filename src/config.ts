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
};

export type Config = {
  alpaca: { keyId: string; secretKey: string; baseUrl: string };
  dataDir: string;
  port: number;
  loopIntervalMinutes: number;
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

  const risk = { ...RISK_DEFAULTS };
  for (const key of Object.keys(RISK_DEFAULTS) as (keyof RiskSettings)[]) {
    const name = `RISK_${toUpperSnake(key)}`;
    risk[key] = positiveNumber(blankToUndefined(env[name]) as string | undefined, RISK_DEFAULTS[key], name);
  }

  return {
    alpaca: {
      keyId: required(e.APCA_API_KEY_ID, "APCA_API_KEY_ID"),
      secretKey: required(e.APCA_API_SECRET_KEY, "APCA_API_SECRET_KEY"),
      baseUrl,
    },
    dataDir: e.DATA_DIR ?? "data",
    port: positiveNumber(e.PORT, 4108, "PORT"),
    loopIntervalMinutes: positiveNumber(e.LOOP_INTERVAL_MINUTES, 15, "LOOP_INTERVAL_MINUTES"),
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
      maxDraftsPerRun: 3,
      maxWatching: 12,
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
