# tRPC API (`/trpc/<procedure>`)

Source: `src/trpc/routers/`. Queries are `GET /trpc/<proc>?input=<url-encoded JSON>`; `api.sh` does the encoding and unwraps `result.data`. Errors come back as `{error: {message, data: {code, httpStatus}}}` (e.g. `NOT_FOUND`).

## Accounts

The main paper account decides; `status.get` lists followers in `mirrors: [{id, mode, realMoney, allocationUsd, tradingEnabled, failing}]`. `portfolio.overview`, `log.events`, `config.risk`, `config.setRisk`, `status.setTradingEnabled` and `db.query` take an optional `account` (a mirror's id; default `main`). Never switch a mirror on without the user's explicit request: it can be real money. A mirror's theses have the same ids as the main ones.

## status

**`status.get`** (no input)
```
{ running: bool,                     // a run is in progress right now
  lastRun: RunRow | null,            // newest row of `runs` (see schema.md)
  nextSlot: { kind, scheduledFor, canTrade, isLastTick } | null,   // null outside today's schedule
  tradingEnabled: bool,              // kill switch (settings.trading_enabled != "false")
  dryRun: bool, provider: "claude-sdk"|"openrouter",
  models: { cheap, strong },
  marketOpen: bool | null,           // null = Alpaca clock call failed
  dbSizeBytes: number }
```
`lastRun.summary` for ticks: `newsInserted, candidates, reviews, drafts, intents, ordersSubmitted, rejections, llmCalls, llmFailures, gate ("open" or the reason orders were blocked), equity`.

**`status.setTradingEnabled`** mutation `{enabled: bool}` → `{tradingEnabled}`. Logs a `settings.changed` event. Use `mutate.sh`.
**`status.runNow`** mutation → `{runId}`; `CONFLICT` if a run is active, `SERVICE_UNAVAILABLE` if Alpaca is down. Use `mutate.sh`.

## portfolio

**`portfolio.overview`** (no input) — live from Alpaca plus DB:
```
{ account: { equity, lastEquity, cash, tradingBlocked } | null,   // lastEquity = previous close
  positions: [{ symbol, qty, avgEntryPrice, marketValue, currentPrice, unrealizedPlPct,
                thesis: { id, rationale, targetPrice, stopPrice } | null }],
  brokerError: string | null,
  benchmarkStart: ISO | null,
  series: [{ ts, botPct, spyPct | null }] }   // % change since benchmarkStart, one point per run
```
Day P&L = `equity - lastEquity`. `unrealizedPlPct` is already a percent (3 = 3%).

## theses

**`theses.list`** `{status?: "watching"|"active"|"closed"}` → array of thesis rows (`id, symbol, status, createdAt, closedAt, closeReason, currentVersion, catalystPrice, entryPrice, entryStopPrice, enteredAt, qty, adds, exitPrice`) each with `current` = the latest version (`catalyst, rationale, horizon, reviewBy, entryMaxPrice, targetPrice, stopPrice, invalidation[], confidence, newsIds[]`). Omit `status` for all.

**`theses.get`** `{id}` →
```
{ thesis,                 // as in list
  versions: [...],        // thesis_versions, oldest first — how the thesis changed
  reviews: [...],         // thesis_reviews, newest first: verdict, action, whatChanged, reason, confidence, price, llmCallId
  news: [...],            // articles cited by any version
  orders: [...],          // orders rows for this thesis
  lesson: {...} | null }  // post-mortem once closed: outcome, returnPct, vsSpyPct, expected, happened, lesson
```
`reviews` is empty when the thesis was drafted and entered in the same run; the draft's model call is only reachable by SQL, and its `thesis_id` is null: match `purpose = 'thesis.draft'`, the thesis `symbol`, and the `run_id` of version 1 (query in SKILL.md).

## runs

**`runs.list`** `{limit?=50 (≤500), cursor?}` → `{items: RunRow[], nextCursor}` newest first.
**`runs.get`** `{id}` → `{run, events: [...] (by seq), llmCalls: [{id, ts, purpose, tier, model, symbol, thesisId, ok, latencyMs, costUsd}]}`.

## log

**`log.events`** `{limit?, cursor?, type?, symbol?, level?: "info"|"warn"|"error", from?, to?}` → `{items, nextCursor}` newest first. Filters combine; `from`/`to` are inclusive UTC ISO strings; `symbol` is upper-cased for you.
**`log.eventTypes`** → every event type seen so far.
**`log.llmCall`** `{id}` → the full `llm_calls` row: `systemPrompt, userPrompt, rawResponse, parsed, ok, error, tokens, costUsd, latencyMs`. Large — pipe through `jq` and pick fields.
**`log.llmTotals`** `{from?, to?}` → `[{provider, model, calls, failures, inputTokens, outputTokens, costUsd}]`. On `claude-sdk` the cost is notional (subscription), not billed.

## db

**`db.query`** `{sql, limit?=200 (≤1000)}` → `{rows, truncated}`. One read-only `SELECT`, `WITH` or `EXPLAIN` against the live database, stopped after 5 seconds. `BAD_REQUEST` carries SQLite's message. Use `sql.sh`, which wraps it.

## config

**`config.get`** → running config without secrets: `alpaca.baseUrl, dataDir, port, loopIntervalMinutes, tickOffsetMinutes, dryRun, llm {provider, fallbackProvider, models}, discovery {...}, gotify {url, configured}, dashboardPasswordSet`.

**`config.risk`** → `{values, defaults, overrides, limits}`: the risk limits in force, the code defaults, the fields the owner changed, and each field's allowed range (`{max, whole?}`, all must be > 0). Percent fields are fractions (0.05 = 5%).
**`config.setRisk`** mutation `{overrides: {field: number, ...}}` replaces the saved overrides (omitted fields follow the default) and logs `settings.changed`; `BAD_REQUEST` when invalid. Changes the live bot from the next run, so treat it like `mutate.sh`: only on an explicit request.

## Other HTTP

`GET /healthz` → 200 when the server is up (never needs auth). `/` serves the dashboard.
