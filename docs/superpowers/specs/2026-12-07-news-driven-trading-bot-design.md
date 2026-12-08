# News-driven trading bot: design

Date: 2026-12-07
Status: draft, awaiting approval

## 1. Intent

Rebuild the trading bot so that it works unattended on an Alpaca paper account: it finds its own stocks from live news, keeps a written thesis per stock, re-evaluates every thesis on each loop, trades within hard risk limits, and records everything it saw and did so each decision can be reviewed later.

**Why a rebuild.** The current bot has never really operated. Production placed 13 orders on Feb 2–3, 2026 and none since. Its last 100 runs all failed with an OpenRouter 401, and nothing alerted. The research engine scores from JSON files that nothing writes, so every factor is a neutral 0.5. There is no news input. Discovery is Alpaca's movers list, which led it to buy a penny stock (DKI) that lost 97%. Runs are pruned to 100 and the database is wiped on every deploy, so there is no history to learn from.

**Success.** The bot runs for a month on paper without intervention, makes real trades, every trade traces back to a thesis and the inputs behind it, and the dashboard shows its return against holding SPY over the same period.

## 2. Goals, non-goals, anti-goals

**Goals**

- News-first discovery of new stocks, filtered for tradability.
- A thesis memory per stock, versioned, reviewed every loop, with a post-mortem when it closes.
- Flexible holding period: the horizon is part of each thesis (intraday, days, weeks, months).
- Risk rules enforced in code, independent of the model.
- A complete, append-only audit log on storage that survives deploys.
- Alerts on failure, not just on trades.
- Two interchangeable LLM providers: OpenRouter, and the Claude Agent SDK on a Claude subscription.

**Non-goals for this version**

- Short selling, options, crypto, margin, extended-hours trading.
- Fundamentals, SEC filings, earnings calendar, sector data, social sentiment.
- Backtesting.
- The agent-with-tools decider (documented in [agent-with-tools.md](../../agent-with-tools.md) for a later trial).
- The live news stream as a trigger (section 12).
- Self-tuning of weights or prompts.
- Multiple users or accounts.

**Anti-goals** (failure even if it technically works)

- Trading real money by accident. The bot refuses to start if the Alpaca base URL is not the paper URL.
- A decision that cannot be reconstructed from the log.
- Failing silently for weeks.
- The model being able to exceed a risk limit, whatever it outputs. News text is untrusted input; the model has no tools and its output is only ever a structured proposal.

## 3. Constraints

- Stack: Bun, Hono, tRPC, React, shadcn/ui, SQLite, Dokku on the existing VPS (`arkits@agnee`, app `stock-trader`).
- Broker and data: Alpaca paper API with the existing keys. Verified on 2026-12-07 with those keys: news (`/v1beta1/news`), clock (`/v2/clock`), bars, and assets all return 200.
- One process, one instance. The scheduler runs in-process.
- The paper account has $100k equity and 4× margin buying power. The bot uses cash only.

## 4. Approaches considered

**A. Fixed pipeline on a timer (chosen).** Every tick runs the same steps in code; the model is called at fixed points with structured output. Predictable cost, fully replayable, fastest to build. It reacts to news up to one interval late, and the model sees only what the pipeline hands it.

**B. Agent with tools (later trial).** Each tick an agent chooses what to look up using tools. It can chase leads, but cost and run time vary, runs are hard to compare, and there are more ways to fail unattended. Archit wants to try this later, so this design keeps a seam for it (section 6.6) and it is written up in [agent-with-tools.md](../../agent-with-tools.md).

**C. Triggered by the live news stream (next after A).** A headline triggers a review within seconds. It is A plus a stream, so it is added once A has run cleanly (section 12).

Archit picked A, with B documented for later.

## 5. Architecture

```
scheduler ──► run (premarket | tick | postclose | manual)
                │
                ├─ preflight     clock, account, positions, orders, kill switch
                ├─ reconcile     fills, stop-outs, positions without a thesis
                ├─ news ingest   new items since cursor → news table
                ├─ discovery     hard filters → cheap-tier triage → candidates
                ├─ signals       per-symbol snapshot computed in code
                ├─ decider       review each open thesis, draft new ones → intents
                ├─ risk engine   intent → sized order, or a logged rejection
                ├─ execution     submit, attach stop, record
                └─ wrap-up       equity + SPY snapshot, run summary, alerts

every step writes to the event log; every model call is stored in full
```

Suggested module layout (the builder may adjust):

```
src/
  config.ts            zod-validated env
  db/                  schema, migrations, queries
  log/                 event log writer (DB + JSON lines to stdout)
  scheduler/           schedule computation, run lock
  alpaca/              trading client, market data client, news client
  llm/                 provider interface, openrouter, claude-sdk
  pipeline/            preflight, reconcile, news, discovery, signals, wrapup
  decider/             interface, pipeline decider, prompts, schemas
  thesis/              store, state transitions, post-mortem
  risk/                rules and sizing (pure functions)
  execution/           order submission, stop management
  alerts/              gotify
  trpc/                routers
dashboard/             React app
```

## 6. Behavior

### 6.1 Schedule

All times are US Eastern, computed from Alpaca's clock and calendar so holidays and early closes are handled.

| Run | When | Trades? | Purpose |
|---|---|---|---|
| `premarket` | 9:00 | no | Ingest overnight news, review theses, draft new ones |
| `tick` | every 15 min from open+15 to close−15 (9:45 … 15:45 on a normal day) | yes | The full pipeline |
| `postclose` | close+10 | no | Reconcile, post-mortems, daily stats, daily summary |
| `manual` | "Run now" in the dashboard | only if the market is open | Same as a tick |

- The interval is `LOOP_INTERVAL_MINUTES` (default 15).
- Each run is a row keyed by `(kind, scheduled_for)`. That unique key is what prevents double runs across restarts and deploys. A restart mid-day does not trigger an immediate run; it waits for the next scheduled slot.
- If a run is still going when the next is due, the next is recorded as `skipped`.
- A tick has a hard time limit of 12 minutes.
- In a run that does not trade, proposals are logged as deferred and dropped. The next tick decides again with fresh prices; nothing is queued.
- Timestamps are stored in UTC; only schedule computation uses Eastern time.

### 6.2 Reconcile

At the start of every run:

- Pull fills since the last run and update orders and thesis state.
- An active thesis whose position is gone (stop hit) is closed with reason `stop`.
- A position with no thesis gets an adopted thesis (catalyst "inherited position"), reviewed like any other. Positions worth under $1 are ignored as dust.
- An entry order still unfilled from the previous tick is cancelled; its thesis stays `watching`.

### 6.3 News and discovery

- **Ingest.** Fetch all news since the stored cursor, market-wide, and store each item once by Alpaca's news id.
- **Symbol filter.** The feed includes non-US tickers. Keep only symbols in Alpaca's list of active, tradable US equities (cached daily).
- **Hard filters, in code.** Price ≥ $5, 20-day average dollar volume ≥ $20M, not on the exclusion list, no open thesis already.
- **Triage, cheap tier.** One batched call over up to 15 candidates, ranked by headline count and recency. For each: is the news material, direction (bullish, bearish, unclear), is it new or a rehash, one-line reason.
- **Selection.** Up to 3 bullish, material candidates per run go to thesis drafting.
- **Drafting, strong tier.** One call per selected candidate returns either a thesis or a pass with a reason. A new thesis starts as `watching`. A draft may also propose `enter`, which goes through the risk engine in the same run.
- **Cap.** At most 12 `watching` theses. At the cap, discovery is skipped and logged.
- **Symbols that already have a thesis.** Their new headlines go to that thesis's review, not to discovery. This is how bad news on a held stock reaches the bot.

### 6.4 Signals

For each symbol under review, code computes a snapshot and hands it to the model. The model never fetches data itself.

- **News:** items since the last review (headline, summary, source, age), headline counts for the last 24 hours and 7 days.
- **Price:** last price, change on the day, gap against the previous close, change since the last review, change since the catalyst headline.
- **Volume:** today's volume against the 20-day average, adjusted for time of day.
- **Trend:** distance from the 20-day and 50-day averages, 5-day and 20-day return, 14-day RSI, ATR(14) as a percent of price, distance from the 52-week high.
- **Intraday:** the last eight 15-minute bars.
- **Market:** SPY, QQQ and IWM change on the day, SPY against its 50-day average, the stock's move relative to SPY today.
- **Spread:** bid/ask spread as a percent. On the free data plan this comes from one exchange and is a soft signal only.
- **Position:** quantity, average entry, unrealized return, days held, distance to stop and target.
- **Memory:** the current thesis, its last five reviews, lessons for this symbol, and the ten most recent lessons overall.

### 6.5 Thesis memory

One open thesis per symbol.

**States:** `watching` → `active` → `closed`, or `watching` → `closed`.

**A thesis version holds:**

| Field | Meaning |
|---|---|
| catalyst | The news that prompted it, with news ids |
| rationale | Why the stock should move |
| horizon | `intraday`, `days`, `weeks` or `months`, plus a review-by date |
| entry plan | Maximum entry price or entry condition |
| target price | Where the thesis is fulfilled |
| stop price | Where the position is cut |
| invalidation | What would prove the thesis wrong, in words |
| confidence | 0 to 1 |

**Review, every run, every open thesis.** The model receives the signal snapshot and returns:

- `verdict`: `keep`, `revise` or `retire`
- `action`: `none`, `enter`, `add`, `trim` or `exit` (with a fraction for `trim`)
- `what_changed` and `reason`
- `revision`: new field values when the verdict is `revise`
- `confidence`

Each review is stored. A `revise` writes a new version; old versions are never edited.

**Which model reviews.** A thesis with no new headlines and a price move under 1% since its last review is reviewed by the cheap tier. Anything else goes to the strong tier. Every thesis is still evaluated by a model every run.

**Rules enforced in code:**

- `retire` on an active thesis implies `exit`.
- An `intraday` thesis still active at the last tick of the day is exited.
- A `watching` thesis not entered within 3 trading days is closed as `expired`.
- A stop may be raised but never lowered below the stop it was entered with.
- `trim` sells the given fraction of held shares, rounded down, at least one share.

**Close reasons:** `stop`, `thesis_exit` (the review chose to exit), `invalidated` (retired while watching), `expired`, `intraday_close`, `manual`.

**Closing.** In the `postclose` run, each thesis closed that day gets a post-mortem from the strong tier: what it expected, what happened, realized return, return against SPY over the same period, holding time, and a one- or two-sentence lesson. Lessons are stored and fed into later prompts (section 6.4).

### 6.6 The decider seam

The step that turns context into proposals sits behind one interface:

```ts
interface Decider {
  decide(ctx: RunContext): Promise<Intent[]>
}
```

An `Intent` is a proposal such as "enter NVDA under thesis 12" or "exit AMD". It carries no size. Both the pipeline decider built now and the agent decider described in [agent-with-tools.md](../../agent-with-tools.md) emit the same intents into the same risk engine and the same log. This is the only accommodation for approach B in this version.

### 6.7 Risk engine

Pure functions: `(intent, account, positions, thesis, settings) → order | rejection`. Every rejection is logged with the rule that caused it. Defaults, all overridable by env:

| Rule | Default |
|---|---|
| Direction | Long only. A sell never exceeds the held quantity. |
| Shares | Whole shares |
| Funding | Cash only; an order costing more than available cash is rejected |
| Maximum position | 5% of equity at entry |
| Risk per trade | 0.5% of equity between entry and stop |
| Stop | Required, 1% to 10% below entry |
| Maximum open positions | 8 |
| Maximum invested | 60% of equity |
| New entries per day | 4 |
| Daily loss limit | Equity down 2% from the previous close stops new entries for the day; exits still run |
| Minimum confidence to enter | 0.6 |
| Entry cut-off | No new entries after 15:30 |
| Re-entry cooldown | 1 trading day after a stop-out in the same symbol |
| Adds | One add per thesis, within the maximum position |
| Kill switch | Dashboard toggle; when off, the pipeline runs and logs but sends no orders |
| `DRY_RUN` | Same effect as the kill switch, set by env |

**Sizing.** Shares = floor of the smaller of (maximum position ÷ price) and (risk per trade ÷ distance from entry to stop). The model does not choose size.

**Baselines.** The daily loss limit is measured against Alpaca's `last_equity`. The SPY comparison starts on the date of the bot's first run and uses SPY's price change, without dividends.

### 6.8 Execution

- **Entries:** day limit orders priced slightly through the current price so they fill promptly without chasing. Unfilled entries are cancelled at the next tick.
- **Stops:** every position has a stop order resting at the broker, so it is protected between runs. Revising a stop replaces that order.
- **Targets:** not placed at the broker. Reaching the target is handled by the next review, so a thesis can let a winner run.
- **Exits:** cancel the stop, then sell at market.
- **Idempotency:** each order carries a client order id derived from the run, thesis and action, so a retry cannot double-submit.

### 6.9 LLM providers

One interface, two implementations, chosen by `LLM_PROVIDER`.

```ts
interface LlmProvider {
  generate<T>(req: {
    tier: 'cheap' | 'strong'
    purpose: string          // 'triage' | 'thesis.review' | 'thesis.draft' | 'postmortem'
    system: string
    user: string
    schema: ZodSchema<T>
  }): Promise<{ data: T; raw: string; model: string; usage: Usage; latencyMs: number }>
}
```

**OpenRouter.** HTTP chat completions with a strict JSON-schema response format, validated with Zod, one retry on invalid output. Needs `OPENROUTER_API_KEY`. The current key is dead and must be replaced.

**Claude Agent SDK, on a Claude subscription.**

- Package `@anthropic-ai/claude-agent-sdk`. Each call is a single `query()` with no tools, using `outputFormat: { type: 'json_schema', schema }`; the result is read from `structured_output` on the result message.
- Auth: `claude setup-token` (run once, locally) prints a one-year token for a Pro or Max plan. It is set as `CLAUDE_CODE_OAUTH_TOKEN` in Dokku config.
- `ANTHROPIC_API_KEY` must not be set in that environment, because it outranks the subscription token.
- The SDK validates schemas as JSON Schema draft-07.
- Calls count against the subscription's usage limits.
- The SDK runs the Claude Code binary as a subprocess. Whether that works in the Bun Docker image is the main technical risk in this design and is to be proven first (section 13).

**Models.** `LLM_MODEL_CHEAP` and `LLM_MODEL_STRONG`. Defaults for the Claude provider: `claude-haiku-5-5` and `claude-opus-5-5`. OpenRouter defaults are the equivalent model slugs, confirmed by the builder.

**Fallback.** Optional `LLM_FALLBACK_PROVIDER`. If the primary provider fails with an auth or rate-limit error, the call is retried once on the other.

**Failure.** If a review call fails, that thesis gets no action this run; its broker stop still protects it. Section 6.11 covers alerting.

### 6.10 Logging and audit

Everything is append-only and never pruned.

| Table | Holds |
|---|---|
| `runs` | kind, scheduled time, start, finish, status, summary counts, error |
| `events` | run id, timestamp, sequence, type, level, symbol, thesis id, one-line message, JSON data |
| `llm_calls` | run id, provider, model, tier, purpose, symbol, thesis id, full system and user prompt, raw response, parsed result, tokens, cost, latency, error |
| `news`, `news_symbols` | every ingested item and its symbols |
| `theses`, `thesis_versions`, `thesis_reviews`, `lessons` | the thesis memory |
| `orders` | every order with client id, broker id, role (entry, add, trim, exit, stop), prices, status, fills, raw broker response |
| `equity_snapshots` | per run: equity, cash, invested, SPY price |
| `settings` | kill switch, news cursor, benchmark start |

- Event types are dot-namespaced, for example `news.ingested`, `discovery.filtered`, `triage.result`, `thesis.reviewed`, `risk.rejected`, `order.submitted`, `order.filled`, `alert.sent`, `error`.
- Because each model call stores its full prompt, and the prompt contains the signal snapshot, any decision can be reconstructed from `llm_calls` alone.
- The same events are written as JSON lines to stdout for `dokku logs`.
- Expected growth is a few megabytes per day. The dashboard shows database size.

### 6.11 Alerts (Gotify)

- Every order submitted and every fill.
- A run that fails, on the first failure of a streak, and again on recovery.
- Three consecutive runs with LLM failures.
- The daily loss limit being hit.
- A daily summary after the close: trades, open positions, return on the day, return against SPY since start.

### 6.12 Dashboard

- **Overview:** equity against SPY, positions with each thesis in one line, today's return, bot status (last run, next run, provider, kill switch).
- **Theses:** watching, active and closed lists. A thesis page shows the current version, version history, the review timeline, linked news, orders and the post-mortem.
- **Runs:** list, and a per-run timeline of events with click-through to each model call's prompt and response.
- **Log:** a filterable event explorer (type, symbol, date) and model-call totals for tokens and cost.
- **Settings:** read-only config, kill switch, "Run now".

Access stays on Tailscale. If `DASHBOARD_PASSWORD` is set, the app also requires basic auth.

### 6.13 Deploy

- SQLite file at `DATA_DIR/trader.db` in WAL mode, on a Dokku persistent mount (`dokku storage:mount stock-trader <host-dir>:/app/data`). This is a one-time server change.
- Migrations run at startup.
- A `/healthz` endpoint, with Dokku checks re-enabled.
- One web instance.

## 7. What happens to the current code

- **Kept:** Dockerfile, `app.json`, the deploy script, the Hono and tRPC wiring, the dashboard scaffold and shadcn components, `gotify.ts`, and the Alpaca clients as a starting point.
- **Removed:** `research-engine.ts`, `research-data.ts`, `research.ts`, `run-cycle.ts`.
- **Rewritten:** `openrouter.ts` (as a provider), `executor.ts`, `db.ts`, `config.ts`, the tRPC routers, the dashboard views.
- **Old database:** not migrated. `runs.db` holds only failed runs.

## 8. Testing

- Unit tests (`bun test`) for the risk rules and sizing, schedule computation (holiday, early close, daylight-saving change), thesis state transitions, reconcile, and signal calculations.
- Provider tests against mocked HTTP and a mocked SDK.
- A fixture-driven tick test with a fake Alpaca client and a fake provider, asserting the events and orders produced.
- No test makes a live call.
- A CLI command to run one tick against paper with orders disabled.

## 9. Calls made by the designer (not decided by Archit)

1. Rebuild inside this repo and keep the deploy and app shell.
2. Long-only, whole shares, cash only.
3. All risk defaults in section 6.7.
4. Unchanged theses are reviewed by the cheap tier (section 6.5).
5. Stops rest at the broker; targets do not.
6. A stop can be raised but never lowered below its entry stop.
7. Ticks start 15 minutes after the open and end 15 minutes before the close.
8. Inherited positions are adopted as theses rather than sold.
9. Sector context is left out, because Alpaca provides no sector data.
10. Default models: Haiku 5.5 for the cheap tier, Opus 5.5 for the strong tier.
11. Optional provider fallback.
12. Drizzle ORM with migrations for SQLite.
13. The bot refuses to start against a non-paper Alpaca URL.
14. Optional basic auth on the dashboard.

## 10. Needed from Archit

- A new OpenRouter key, or a `claude setup-token` token, or both.
- Approval to add the persistent storage mount on the server.
- Optional: reset the paper account so the SPY comparison starts from a clean $100k.

## 11. Left to the builder

- Exact Alpaca order class for attaching the stop to an entry, and its whole-share constraints.
- Which data feed parameters the account's plan allows for intraday bars and quotes.
- The Agent SDK options that disable all tools and project settings for a bare single-shot call.
- Zod-to-JSON-Schema route for draft-07 (the repo is on Zod 3).
- Prompt wording, limit-order price buffer, LLM concurrency and timeouts.
- Dashboard layout and visual design.

## 12. Next after this version

The live news stream as a second trigger: a headline on a held or watched symbol starts a run limited to that symbol. The pipeline takes its trigger and an optional symbol subset as inputs so this can reuse it.

## 13. Suggested build order

1. Foundation: config, database, event log, scheduler, alerts, persistent mount.
2. LLM providers, starting with a spike that proves the Agent SDK runs in the Docker image.
3. News ingest, discovery, signals.
4. Thesis memory and review.
5. Risk engine, execution, reconcile.
6. Dashboard.
7. Post-close run and the SPY benchmark.
