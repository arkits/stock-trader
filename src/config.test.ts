import { expect, test } from "bun:test";
import { loadConfig } from "./config";

const base = { APCA_API_KEY_ID: "k", APCA_API_SECRET_KEY: "s", CLAUDE_CODE_OAUTH_TOKEN: "t" };

test("defaults", () => {
  const c = loadConfig(base);
  expect(c.alpaca.baseUrl).toBe("https://paper-api.alpaca.markets");
  expect(c.dryRun).toBe(true);
  expect(c.loopIntervalMinutes).toBe(15);
  expect(c.tickOffsetMinutes).toBe(6);
  expect(c.port).toBe(4108);
  expect(c.dataDir).toBe("data");
  expect(c.llm.provider).toBe("claude-sdk");
  expect(c.llm.fallbackProvider).toBeNull();
  expect(c.llm.models["claude-sdk"]).toEqual({ cheap: "claude-haiku-5-5", strong: "claude-opus-5-5" });
  expect(c.llm.models.openrouter).toBeNull();
  expect(c.risk).toMatchObject({
    maxPositionPct: 0.05, riskPerTradePct: 0.005, minStopPct: 0.01, maxStopPct: 0.1,
    maxOpenPositions: 8, maxInvestedPct: 0.6, maxEntriesPerDay: 4, dailyLossLimitPct: 0.02, minConfidence: 0.6,
    entryCutoffMinutes: 30, cooldownTradingDays: 1, watchTtlTradingDays: 3, entryLimitBufferPct: 0.002, maxAdds: 1,
  });
  expect(c.discovery).toMatchObject({
    minPrice: 5, minAvgDollarVolume: 20_000_000, maxTriageCandidates: 15, maxDraftsPerRun: 4, maxWatching: 15, scanMarket: true,
    excludeSymbols: [],
  });
  expect(c.gotify).toEqual({ url: null, token: null });
  expect(c.dashboardPassword).toBeNull();
});

test("TICK_OFFSET_MINUTES accepts 0 and rejects values at or above the loop interval", () => {
  expect(loadConfig({ ...base, TICK_OFFSET_MINUTES: "0" }).tickOffsetMinutes).toBe(0);
  expect(() => loadConfig({ ...base, TICK_OFFSET_MINUTES: "15" })).toThrow("TICK_OFFSET_MINUTES");
  expect(() => loadConfig({ ...base, TICK_OFFSET_MINUTES: "2.5" })).toThrow("TICK_OFFSET_MINUTES");
  expect(() => loadConfig({ ...base, TICK_OFFSET_MINUTES: "-1" })).toThrow("TICK_OFFSET_MINUTES");
});

test("rejects a non-paper URL", () => {
  expect(() => loadConfig({ ...base, APCA_API_BASE_URL: "https://api.alpaca.markets" })).toThrow(/paper/);
});

test("accepts the paper URL with a trailing slash", () => {
  expect(loadConfig({ ...base, APCA_API_BASE_URL: "https://paper-api.alpaca.markets/" }).alpaca.baseUrl).toBe(
    "https://paper-api.alpaca.markets"
  );
});

test("claude-sdk requires the oauth token", () => {
  expect(() => loadConfig({ ...base, CLAUDE_CODE_OAUTH_TOKEN: undefined })).toThrow(/CLAUDE_CODE_OAUTH_TOKEN/);
});

test("claude-sdk refuses ANTHROPIC_API_KEY", () => {
  expect(() => loadConfig({ ...base, ANTHROPIC_API_KEY: "x" })).toThrow(/ANTHROPIC_API_KEY/);
});

test("openrouter requires key and both model names", () => {
  expect(() => loadConfig({ ...base, LLM_PROVIDER: "openrouter", OPENROUTER_API_KEY: "k" })).toThrow(/OPENROUTER_MODEL/);
});

test("openrouter fully configured", () => {
  const c = loadConfig({
    APCA_API_KEY_ID: "k", APCA_API_SECRET_KEY: "s", LLM_PROVIDER: "openrouter", OPENROUTER_API_KEY: "ok",
    OPENROUTER_MODEL_CHEAP: "a/cheap", OPENROUTER_MODEL_STRONG: "a/strong",
  });
  expect(c.llm.provider).toBe("openrouter");
  expect(c.llm.models.openrouter).toEqual({ cheap: "a/cheap", strong: "a/strong" });
  expect(c.llm.models["claude-sdk"]).toBeNull();
});

test("fallback provider must be configured too", () => {
  expect(() => loadConfig({ ...base, LLM_FALLBACK_PROVIDER: "openrouter" })).toThrow(/OPENROUTER/);
});

test("RISK_MAX_OPEN_POSITIONS overrides", () => {
  expect(loadConfig({ ...base, RISK_MAX_OPEN_POSITIONS: "3" }).risk.maxOpenPositions).toBe(3);
});

test("DRY_RUN=false and EXCLUDE_SYMBOLS parse", () => {
  const c = loadConfig({ ...base, DRY_RUN: "false", EXCLUDE_SYMBOLS: "tsla, gme" });
  expect(c.dryRun).toBe(false);
  expect(c.discovery.excludeSymbols).toEqual(["TSLA", "GME"]);
});

test("missing Alpaca keys is an error naming the variable", () => {
  expect(() => loadConfig({ CLAUDE_CODE_OAUTH_TOKEN: "t" })).toThrow(/APCA_API_KEY_ID/);
});

test("RISK_* overrides out of their sensible range are refused", () => {
  expect(() => loadConfig({ ...base, RISK_MAX_POSITION_PCT: "5" })).toThrow("RISK_MAX_POSITION_PCT");
  expect(() => loadConfig({ ...base, RISK_MAX_OPEN_POSITIONS: "2.5" })).toThrow("whole number");
  expect(() => loadConfig({ ...base, RISK_MIN_CONFIDENCE: "1.5" })).toThrow("RISK_MIN_CONFIDENCE");
  expect(() => loadConfig({ ...base, RISK_MIN_STOP_PCT: "0.2" })).toThrow("RISK_MIN_STOP_PCT");
  expect(() => loadConfig({ ...base, RISK_ENTRY_CUTOFF_MINUTES: "500" })).toThrow("RISK_ENTRY_CUTOFF_MINUTES");
  expect(loadConfig({ ...base, RISK_MAX_POSITION_PCT: "0.1", RISK_MAX_OPEN_POSITIONS: "3" }).risk).toMatchObject({ maxPositionPct: 0.1, maxOpenPositions: 3 });
});
