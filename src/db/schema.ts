import { sql } from "drizzle-orm";
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

const json = <T>(name: string) => text(name, { mode: "json" }).$type<T>();

export const runs = sqliteTable(
  "runs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind", { enum: ["premarket", "tick", "postclose", "manual"] }).notNull(),
    scheduledFor: text("scheduled_for").notNull(),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
    status: text("status", { enum: ["running", "ok", "partial", "failed", "skipped"] }).notNull(),
    canTrade: integer("can_trade", { mode: "boolean" }).notNull(),
    summary: json<Record<string, unknown>>("summary"),
    error: text("error"),
  },
  (t) => [uniqueIndex("runs_kind_slot").on(t.kind, t.scheduledFor)]
);

export const events = sqliteTable(
  "events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: integer("run_id"),
    ts: text("ts").notNull(),
    seq: integer("seq").notNull(),
    type: text("type").notNull(),
    level: text("level", { enum: ["info", "warn", "error"] }).notNull(),
    symbol: text("symbol"),
    thesisId: integer("thesis_id"),
    message: text("message").notNull(),
    data: json<unknown>("data"),
  },
  (t) => [
    index("events_run").on(t.runId),
    index("events_symbol").on(t.symbol),
    index("events_thesis").on(t.thesisId),
    index("events_type").on(t.type),
    index("events_ts").on(t.ts),
  ]
);

export const llmCalls = sqliteTable(
  "llm_calls",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: integer("run_id"),
    ts: text("ts").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    tier: text("tier", { enum: ["cheap", "strong"] }).notNull(),
    purpose: text("purpose").notNull(),
    symbol: text("symbol"),
    thesisId: integer("thesis_id"),
    systemPrompt: text("system_prompt").notNull(),
    userPrompt: text("user_prompt").notNull(),
    rawResponse: text("raw_response"),
    parsed: json<unknown>("parsed"),
    ok: integer("ok", { mode: "boolean" }).notNull(),
    error: text("error"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    costUsd: real("cost_usd"),
    latencyMs: integer("latency_ms").notNull(),
  },
  (t) => [index("llm_calls_run").on(t.runId), index("llm_calls_thesis").on(t.thesisId), index("llm_calls_ts").on(t.ts)]
);

export const news = sqliteTable(
  "news",
  {
    id: integer("id").primaryKey(),
    createdAt: text("created_at").notNull(),
    headline: text("headline").notNull(),
    summary: text("summary").notNull(),
    source: text("source").notNull(),
    url: text("url").notNull(),
    symbols: json<string[]>("symbols").notNull(),
    ingestedAt: text("ingested_at").notNull(),
    runId: integer("run_id"),
  },
  (t) => [index("news_created").on(t.createdAt)]
);

export const newsSymbols = sqliteTable(
  "news_symbols",
  {
    newsId: integer("news_id").notNull(),
    symbol: text("symbol").notNull(),
  },
  (t) => [primaryKey({ columns: [t.newsId, t.symbol] }), index("news_symbols_symbol").on(t.symbol)]
);

export const theses = sqliteTable(
  "theses",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    symbol: text("symbol").notNull(),
    status: text("status", { enum: ["watching", "active", "closed"] }).notNull(),
    direction: text("direction", { enum: ["long"] }).notNull(),
    createdAt: text("created_at").notNull(),
    closedAt: text("closed_at"),
    closeReason: text("close_reason", {
      enum: ["stop", "thesis_exit", "invalidated", "expired", "intraday_close", "manual", "swapped"],
    }),
    currentVersion: integer("current_version").notNull(),
    catalystPrice: real("catalyst_price"),
    entryPrice: real("entry_price"),
    entryStopPrice: real("entry_stop_price"),
    enteredAt: text("entered_at"),
    qty: integer("qty").notNull(),
    adds: integer("adds").notNull(),
    exitPrice: real("exit_price"),
  },
  (t) => [
    uniqueIndex("theses_one_open_per_symbol").on(t.symbol).where(sql`${t.status} != 'closed'`),
    index("theses_status").on(t.status),
  ]
);

export const thesisVersions = sqliteTable(
  "thesis_versions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    thesisId: integer("thesis_id").notNull(),
    version: integer("version").notNull(),
    createdAt: text("created_at").notNull(),
    runId: integer("run_id"),
    catalyst: text("catalyst").notNull(),
    newsIds: json<number[]>("news_ids").notNull(),
    rationale: text("rationale").notNull(),
    horizon: text("horizon", { enum: ["intraday", "days", "weeks", "months"] }).notNull(),
    reviewBy: text("review_by").notNull(),
    entryMaxPrice: real("entry_max_price").notNull(),
    targetPrice: real("target_price").notNull(),
    stopPrice: real("stop_price").notNull(),
    invalidation: json<string[]>("invalidation").notNull(),
    confidence: real("confidence").notNull(),
  },
  (t) => [uniqueIndex("thesis_versions_unique").on(t.thesisId, t.version)]
);

export const thesisReviews = sqliteTable(
  "thesis_reviews",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    thesisId: integer("thesis_id").notNull(),
    runId: integer("run_id").notNull(),
    ts: text("ts").notNull(),
    versionReviewed: integer("version_reviewed").notNull(),
    tier: text("tier", { enum: ["cheap", "strong"] }).notNull(),
    price: real("price"),
    verdict: text("verdict", { enum: ["keep", "revise", "retire"] }).notNull(),
    action: text("action", { enum: ["none", "enter", "add", "trim", "exit"] }).notNull(),
    trimFraction: real("trim_fraction"),
    whatChanged: text("what_changed").notNull(),
    reason: text("reason").notNull(),
    confidence: real("confidence").notNull(),
    resultingVersion: integer("resulting_version"),
    llmCallId: integer("llm_call_id").notNull(),
  },
  (t) => [index("thesis_reviews_thesis").on(t.thesisId), index("thesis_reviews_run").on(t.runId)]
);

export const lessons = sqliteTable(
  "lessons",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    thesisId: integer("thesis_id").notNull(),
    symbol: text("symbol").notNull(),
    createdAt: text("created_at").notNull(),
    outcome: text("outcome", { enum: ["win", "loss", "flat", "not_entered", "unknown"] }).notNull(),
    returnPct: real("return_pct"),
    vsSpyPct: real("vs_spy_pct"),
    holdingDays: real("holding_days"),
    expected: text("expected").notNull(),
    happened: text("happened").notNull(),
    lesson: text("lesson").notNull(),
  },
  (t) => [index("lessons_symbol").on(t.symbol), index("lessons_thesis").on(t.thesisId)]
);

export const orders = sqliteTable(
  "orders",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    clientOrderId: text("client_order_id").notNull(),
    alpacaOrderId: text("alpaca_order_id"),
    thesisId: integer("thesis_id").notNull(),
    runId: integer("run_id").notNull(),
    symbol: text("symbol").notNull(),
    side: text("side", { enum: ["buy", "sell"] }).notNull(),
    role: text("role", { enum: ["entry", "add", "trim", "exit", "stop"] }).notNull(),
    type: text("type", { enum: ["market", "limit", "stop"] }).notNull(),
    qty: integer("qty").notNull(),
    limitPrice: real("limit_price"),
    stopPrice: real("stop_price"),
    status: text("status").notNull(),
    submittedAt: text("submitted_at").notNull(),
    filledAt: text("filled_at"),
    filledQty: integer("filled_qty").notNull(),
    filledAvgPrice: real("filled_avg_price"),
    raw: json<unknown>("raw"),
  },
  (t) => [
    uniqueIndex("orders_client_order_id").on(t.clientOrderId),
    index("orders_thesis").on(t.thesisId),
    index("orders_run").on(t.runId),
    index("orders_symbol").on(t.symbol),
  ]
);

export const equitySnapshots = sqliteTable(
  "equity_snapshots",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: integer("run_id"),
    ts: text("ts").notNull(),
    equity: real("equity").notNull(),
    cash: real("cash").notNull(),
    invested: real("invested").notNull(),
    spyPrice: real("spy_price"),
  },
  (t) => [index("equity_snapshots_ts").on(t.ts)]
);

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/** Sector and industry per symbol, from Nasdaq's screener file. Refreshed once a day; the last good copy is kept on failure. */
export const symbolSectors = sqliteTable("symbol_sectors", {
  symbol: text("symbol").primaryKey(),
  sector: text("sector").notNull(),
  industry: text("industry").notNull(),
  updatedAt: text("updated_at").notNull(),
});
