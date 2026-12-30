# Live database (`/app/data/trader.db`, SQLite)

Source of truth: `src/db/schema.ts`. Column names are snake_case in SQL. All timestamps are UTC ISO-8601 text, so `ts >= '2026-12-08'` and `substr(ts,1,10)` work. JSON columns are text: use `json_extract(col, '$.key')` / `json_each(col)`.

## Tables

| Table | What a row is | Key columns |
|---|---|---|
| `runs` | One scheduled or manual pipeline run | `kind` premarket\|tick\|postclose\|manual · `status` running\|ok\|partial\|failed\|skipped · `can_trade` · `scheduled_for, started_at, finished_at` · `summary` JSON · `error` |
| `events` | Structured audit log (also printed to stdout) | `run_id` (null = outside a run) · `ts, seq` · `type` · `level` info\|warn\|error · `symbol, thesis_id` · `message` · `data` JSON |
| `llm_calls` | Every model call | `run_id, ts, provider, model, tier` cheap\|strong · `purpose` · `symbol, thesis_id` (null for `thesis.draft`) · `system_prompt, user_prompt, raw_response, parsed` · `ok, error` · `input_tokens, output_tokens, cost_usd, latency_ms` |
| `news` | Ingested Alpaca news articles | `id` (Alpaca id) · `created_at, headline, summary, source, url` · `symbols` JSON array · `run_id` |
| `news_symbols` | news ↔ symbol join | `news_id, symbol` |
| `theses` | One trade idea on one symbol; at most one non-closed per symbol | `status` watching\|active\|closed · `close_reason` stop\|thesis_exit\|invalidated\|expired\|intraday_close\|manual\|swapped · `current_version` · `catalyst_price, entry_price, entry_stop_price, entered_at, qty, adds, exit_price` |
| `thesis_versions` | Each revision of a thesis | `thesis_id, version, run_id` · `catalyst, rationale` · `horizon` intraday\|days\|weeks\|months · `review_by` · `entry_max_price, target_price, stop_price` · `invalidation` JSON · `confidence` · `news_ids` JSON |
| `thesis_reviews` | A model review of an open thesis | `thesis_id, run_id, ts, version_reviewed, tier, price` · `verdict` keep\|revise\|retire · `action` none\|enter\|add\|trim\|exit · `trim_fraction` · `what_changed, reason, confidence` · `resulting_version` · `llm_call_id` |
| `orders` | Every order the bot sent | `client_order_id, alpaca_order_id, thesis_id, run_id, symbol` · `side` buy\|sell · `role` entry\|add\|trim\|exit\|stop · `type` market\|limit\|stop · `qty, limit_price, stop_price` · `status` (Alpaca status text) · `submitted_at, filled_at, filled_qty, filled_avg_price` · `raw` JSON |
| `lessons` | Post-mortem of a closed thesis (postclose run) | `thesis_id, symbol` · `outcome` win\|loss\|flat\|not_entered\|unknown · `return_pct, vs_spy_pct, holding_days` · `expected, happened, lesson` |
| `equity_snapshots` | Account value per run | `run_id, ts, equity, cash, invested, spy_price` |
| `settings` | Runtime key/value | `risk` (JSON of the risk limits changed from their code defaults), `trading_enabled` (absent = true), `benchmark_start`, `benchmark_spy_price`, `benchmark_equity`, `news_cursor`, `dust_logged_on` |

Run ids have gaps (slot claims that lost a race); don't infer a count from `max(id)`.

## LLM call purposes

`triage` (cheap: which news matters) · `thesis.draft` (strong: new thesis) · `thesis.review` (cheap or strong: keep/revise/retire + action) · `postmortem` (strong: lesson after close).

## Event types (by area)

- run: `run.started`, `run.preflight` (data.gate tells whether orders are allowed), `run.finished`, `run.failed`, `scheduler.error`
- news/discovery: `news.ingested`, `triage.result`, `triage.failed`, `triage.unknown_symbol`, `discovery.filtered`, `discovery.skipped`, `discovery.scan_failed`
- thesis: `thesis.created`, `thesis.passed`, `thesis.draft_failed`, `thesis.create_failed`, `thesis.reviewed`, `thesis.review_failed`, `thesis.revision_ignored`, `thesis.entered`, `thesis.adopted`, `thesis.stop_clamped`, `thesis.expired`, `thesis.closed`, `thesis.postmortem`, `postmortem.failed`
- risk/intents: `risk.approved`, `risk.rejected`, `risk.daily_loss_limit`, `swap.approved` (a refused swap is in `risk.rejected` data.swapRefused), `intent.deferred`, `intent.dropped`, `intent.invalid`
- orders: `order.submitted`, `order.filled`, `order.unfilled`, `order.cancelled_unfilled`, `order.blocked`, `order.capped`, `order.skipped`, `order.recovered`, `order.fill_orphaned`, `stop.rejected`
- reconcile: `reconcile.qty_adjusted`, `reconcile.order_missing`, `reconcile.orphan_order`, `reconcile.short_position`, `reconcile.cancel_skipped`, `reconcile.dust`
- other: `settings.changed`, `alert.sent`, `api.error`, `summary.daily`, `server.started`, `server.stopping`, `server.stopped`

`log.eventTypes` lists the types that actually occurred.

## Schedule (US/Eastern trading days, from Alpaca's calendar)

`premarket` 30 min before open (no trading) → `tick` every `LOOP_INTERVAL_MINUTES` (15) starting 15 min after open plus `TICK_OFFSET_MINUTES`, last one flagged `isLastTick` → `postclose` 10 min after close (post-mortems, daily summary). Manual runs use `kind = manual`.

## Useful queries

```sql
-- Closed-trade scorecard
select outcome, count(*) n, round(avg(return_pct),2) avg_ret, round(avg(vs_spy_pct),2) avg_vs_spy
from lessons group by outcome;

-- Today's fills
select o.submitted_at, o.symbol, o.role, o.side, o.filled_qty, o.filled_avg_price, o.status
from orders o where o.submitted_at >= date('now') order by o.id;

-- Why risk rejected things today
select ts, symbol, message from events where type = 'risk.rejected' and ts >= date('now') order by id desc;

-- Model spend and failure rate per purpose, last 7 days
select purpose, tier, count(*) calls, sum(not ok) failed, round(sum(cost_usd),4) usd, round(avg(latency_ms)) ms
from llm_calls where ts >= date('now','-7 day') group by 1,2 order by usd desc;

-- Most-cited news symbols today
select symbol, count(*) from news_symbols ns join news n on n.id = ns.news_id
where n.created_at >= date('now') group by 1 order by 2 desc limit 15;
```
