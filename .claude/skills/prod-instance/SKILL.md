---
name: prod-instance
description: Use when the user asks anything about the deployed / production / live stock-trader bot on agnee — how it's doing, P&L, equity vs SPY, positions, theses, orders, fills, why it bought or sold something, recent runs, errors or warnings, LLM calls/cost, what's deployed, logs, or asks to pause trading or trigger a run.
---

# Querying the deployed stock-trader

The bot runs as Dokku app `stock-trader` on `arkits@agnee`. It trades an **Alpaca paper account with `DRY_RUN=false`**, so orders are real (paper) orders. Answer questions from live data, not from the code or from memory.

Scripts live in `.claude/skills/prod-instance/scripts/` (run from the repo root, always via `bash`):

| Need | Command |
|---|---|
| "How's the bot doing?" — start here | `bash .claude/skills/prod-instance/scripts/snapshot.sh` |
| Any tRPC query (read-only) | `bash .claude/skills/prod-instance/scripts/api.sh <proc> '<json>'` |
| Ad-hoc SQL on the live DB (read-only) | `bash .claude/skills/prod-instance/scripts/sql.sh "<select ...>" [table]` |
| Container log tail (JSON events) | `bash .claude/skills/prod-instance/scripts/logs.sh app 200` |
| Auto-deploy log / running commit | `bash .claude/skills/prod-instance/scripts/logs.sh deploy` / `logs.sh dokku` |
| Kill switch / manual run | `bash .claude/skills/prod-instance/scripts/mutate.sh trading off\|on` / `mutate.sh run-now` |

References (read the one you need):
- `reference/api.md` — every tRPC procedure, its input and output shape.
- `reference/schema.md` — SQLite tables, enums, event types, LLM call purposes, run schedule. Read before writing SQL.

## Choosing a source

1. **tRPC (`api.sh`)** first: it is what the dashboard sees, includes the live broker account/positions, and needs no SSH.
2. **SQL (`sql.sh`)** when you need aggregates, joins, or fields the API doesn't expose (e.g. win rate from `lessons`, orders across theses, `settings` rows). It goes through the `db.query` endpoint (no SSH): read-only, at most 1000 rows and 5 seconds.
3. **Logs (`logs.sh`)** for crashes, startup, and anything that happened outside a run. The `events` table already holds every structured event, so prefer `log.events` for history.

## Answering well

- Times in the DB and API are UTC ISO strings. The market runs on US/Eastern; convert when you tell the user times.
- `log.events`, `runs.list` page newest-first with `limit` (max 500) and `cursor` = previous `nextCursor`.
- To explain why it bought/sold X: position or event → `thesisId` → `theses.get` (versions, reviews, news, orders, lesson). A review's `llmCallId` → `log.llmCall` gives the full prompt and raw answer. A thesis entered straight from its draft has **no reviews**; draft calls are logged before the thesis exists (`thesis_id` is null), so match on symbol and the version-1 run: `sql.sh "select c.id from llm_calls c join thesis_versions v on v.thesis_id=<id> and v.version=1 and c.run_id=v.run_id where c.purpose='thesis.draft' and c.symbol='<SYM>'"`. Quote the model's `reason`/`rationale`; don't paraphrase it into something it didn't say.
- `portfolio.overview.series` gives bot vs SPY % since `benchmarkStart`; the latest point is the headline comparison. Tell the user how long that window is (it may be only days), and note cash share when the bot lags a rising SPY — being underinvested is a different problem from picking losers.
- Outside market hours, the live `account.equity` uses thin after-hours prices and `lastEquity` may still be the previous session's close, so `snapshot.sh`'s `dayPnl` is wrong then. For "how did we do today" after the close, use the postclose `summary.daily` event (`api.sh log.events '{"limit":1,"type":"summary.daily"}'`) and the last `equity_snapshots` row; mention after-hours drift separately.
- Positions with `thesisId: null` are untracked by the bot (orphans/dust); say so instead of inventing a thesis.
- If `brokerError` is set or `marketOpen` is null, Alpaca was unreachable — DB data is still valid.
- Report numbers you fetched; if a query failed, say which one and show the error.

## Changing the live bot

`mutate.sh` toggles the kill switch or starts a manual run. Run it **only when the user asked for that exact action in the current message or conversation**. A question ("should we pause?") is not a request. Before running, state what it will do; afterwards, verify with `api.sh status.get`.

Not covered here, and needing the user's explicit go-ahead each time: changing Dokku config (`deploy-env-to-dokku.sh`, which refuses `DRY_RUN=false` without `--live`), restarting/rebuilding the app, `git push` to `main` (that auto-deploys), or anything that writes to `/var/lib/dokku/data/storage/stock-trader`.

## Connection details

Defaults are in `scripts/env.sh` and can be overridden by env vars: `ST_URL` (`http://100.82.97.113:4108`, Tailscale), `ST_SSH` (`arkits@agnee`), `ST_APP` (`stock-trader`). If the app is given a `DASHBOARD_PASSWORD`, export it and the scripts send Basic auth. `/healthz` is always open.

Troubleshooting: curl timeout → Tailscale is down on this machine or the container is stopped (`logs.sh dokku`). `401` → `DASHBOARD_PASSWORD` needed. SSH only matters for `logs.sh`; `sql.sh` and `api.sh` use HTTP.
