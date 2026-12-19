import { z } from "zod";

export const PAPER_URL = "https://paper-api.alpaca.markets";
export const LIVE_URL = "https://api.alpaca.markets";

/**
 * A second Alpaca account that follows the main one's trades. Only here may the live URL appear.
 * `dry-run` reads the account and logs what it would send; only `on` can send orders, and then the account's own
 * dashboard switch must be on as well.
 */
export type MirrorConfig = {
  id: string;
  alpaca: { keyId: string; secretKey: string; baseUrl: string };
  mode: "dry-run" | "on";
  /** The most the bot may put to work in this account. Limits are measured against it, not the whole account. */
  allocationUsd: number;
};

export type ProviderName = "openrouter" | "claude-sdk";

export type Config = {
  alpaca: { keyId: string; secretKey: string; baseUrl: string };
  dataDir: string;
  port: number;
  loopIntervalMinutes: number;
  /** Minutes added to every tick time, to land just after the news feed's bursts. Below the loop interval. */
  tickOffsetMinutes: number;
  dryRun: boolean;
  draftCooldown: "off" | "observe" | "enforce";
  llm: {
    provider: ProviderName;
    fallbackProvider: ProviderName | null;
    openRouterApiKey: string | null;
    claudeOauthToken: string | null;
    models: Record<ProviderName, { cheap: string; strong: string } | null>;
  };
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
  mirrors: MirrorConfig[];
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
  DRAFT_COOLDOWN: z.enum(["off", "observe", "enforce"]).default("observe"),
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
  MIRROR_ACCOUNTS: str,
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
 * MIRROR_ACCOUNTS=live lists the accounts; each reads MIRROR_<ID>_KEY_ID, _SECRET_KEY, _BASE_URL, _MODE and _ALLOCATION_USD.
 * An account whose mode is missing or `off` is left out entirely. Anything unclear stops the start-up: this can be real money.
 */
function loadMirrors(env: Env, list: string | undefined, mainKeyId: string, dashboardPassword: string | undefined): MirrorConfig[] {
  const ids = (list ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const out: MirrorConfig[] = [];
  const keys = new Set([mainKeyId]);
  if (new Set(ids).size !== ids.length) throw new Error("MIRROR_ACCOUNTS names an account twice");
  for (const id of ids) {
    if (!/^[a-z][a-z0-9_]{0,19}$/.test(id) || id === "main") throw new Error(`Invalid MIRROR_ACCOUNTS name "${id}"`);
    const name = (field: string) => `MIRROR_${id.toUpperCase()}_${field}`;
    const read = (field: string) => env[name(field)]?.trim() || undefined;
    const mode = (read("MODE") ?? "off").toLowerCase();
    if (mode === "off") continue;
    if (mode !== "dry-run" && mode !== "on") throw new Error(`Invalid env ${name("MODE")}: expected off, dry-run or on, got "${mode}"`);
    const keyId = required(read("KEY_ID"), name("KEY_ID"));
    if (keys.has(keyId)) throw new Error(`${name("KEY_ID")} is already used by another account`);
    keys.add(keyId);
    const baseUrl = required(read("BASE_URL"), name("BASE_URL")).replace(/\/+$/, "");
    if (baseUrl !== PAPER_URL && baseUrl !== LIVE_URL) throw new Error(`${name("BASE_URL")} must be ${LIVE_URL} or ${PAPER_URL}`);
    if (mode === "on" && !dashboardPassword) {
      throw new Error(`${name("MODE")}=on needs DASHBOARD_PASSWORD: without it anyone who can reach the dashboard could trade this account`);
    }
    out.push({
      id, mode, alpaca: { keyId, secretKey: required(read("SECRET_KEY"), name("SECRET_KEY")), baseUrl },
      allocationUsd: positiveNumber(required(read("ALLOCATION_USD"), name("ALLOCATION_USD")), 0, name("ALLOCATION_USD")),
    });
  }
  return out;
}

/**
 * Alpaca's news feed (fiscal.ai) publishes in bursts at :01-:05 and :31-:35. With the default 15-minute loop, an offset
 * of 6 puts ticks at :06, :21, :36 and :51, so two of every four ticks see headlines a few minutes old instead of 14.
 */
const DEFAULT_TICK_OFFSET_MIN = 6;

export function loadConfig(env: Env = process.env): Config {
  const e = EnvSchema.parse(env);

  const baseUrl = (e.APCA_API_BASE_URL ?? PAPER_URL).replace(/\/+$/, "");
  if (baseUrl !== PAPER_URL) {
    throw new Error(`APCA_API_BASE_URL must be the paper URL ${PAPER_URL}; the main account only trades on paper.`);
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
    draftCooldown: e.DRAFT_COOLDOWN,
    dryRun: (e.DRY_RUN ?? "true").toLowerCase() !== "false",
    llm: {
      provider: llmProvider,
      fallbackProvider,
      openRouterApiKey: e.OPENROUTER_API_KEY ?? null,
      claudeOauthToken: e.CLAUDE_CODE_OAUTH_TOKEN ?? null,
      models,
    },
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
    mirrors: loadMirrors(env, e.MIRROR_ACCOUNTS, required(e.APCA_API_KEY_ID, "APCA_API_KEY_ID"), e.DASHBOARD_PASSWORD),
  };
}
