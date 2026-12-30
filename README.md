# Stock Trader

An autonomous, news-driven trading bot for an **Alpaca paper account**. Every 15 minutes during market hours it reads the latest headlines, finds stocks whose news matters, writes a thesis for the best ideas, reviews every thesis it already holds, and trades through a risk engine that the model cannot override. Everything it does is logged and can be traced in the dashboard.

- **Design:** [docs/superpowers/specs/2026-12-07-news-driven-trading-bot-design.md](docs/superpowers/specs/2026-12-07-news-driven-trading-bot-design.md)
- **Later idea (an agent with tools in place of the fixed pipeline):** [docs/agent-with-tools.md](docs/agent-with-tools.md)

**Stack:** Bun, Hono + tRPC, React + Vite + shadcn/ui, SQLite (Drizzle), Alpaca trading/market-data/news APIs, Claude Agent SDK or OpenRouter.

## How it works

One process runs a scheduler and a web server. The scheduler starts a **run** at fixed times on each trading day:

| Run | When (Eastern) | Can trade |
|---|---|---|
| `premarket` | 09:00 | no |
| `tick` | every 15 min, 09:51–15:36 (offset to land just after the news feed's :01–:05 and :31–:35 bursts) | yes |
| `postclose` | 16:10 | no |
| `manual` | "Run now" in the dashboard | only while the market is open |

Each run is the same fixed pipeline:

1. **Preflight.** Account, market clock, kill switch, daily loss limit.
2. **Reconcile.** Bring the database in line with the broker: fills, cancelled orders, positions closed elsewhere, positions to adopt. Make sure every held position has a stop order at the broker.
3. **News.** Ingest new Alpaca headlines.
4. **Signals.** Price, volume, trend and market context for each stock in play. Computed in code. This includes relative strength against SPY (20-day return minus SPY's), the opening-range high (the first 15-minute bar), the highest close since entry, and the **market regime**: `risk_off` when SPY is below its 200-day average, `caution` below its 50-day, `risk_on` otherwise.
5. **Discovery.** Screen stocks with fresh news plus today's top gainers and most-traded stocks (`DISCOVERY_SCAN_MARKET`, on by default), drop the illiquid and the cheap, rank by how unusual the news flow and the price reaction are, and ask the cheap model to pick from the top 15: a fresh bullish catalyst or strong momentum.
6. **Decide.** The model reviews every open thesis (keep, revise or retire; enter, add, trim or exit) and drafts a thesis for up to four new candidates. It sees how much cash is idle and is told to keep the account invested: enter good setups and add to positions that are working. It returns structured proposals only.
7. **Trailing stops.** While the market is open, code raises the stop of every held position. It uses a chandelier exit: the highest close since entry minus 3 ATRs. Once the position is 1.5 times its initial risk in profit, the stop moves to breakeven (the entry price). Stops only ever go up, and the broker's stop order is updated in the same run.
8. **Risk.** Code sizes each order and checks it against the limits below. A rejected proposal is logged with the rule that stopped it.
9. **Execute.** Sells first, then buys. The price is read again right before each buy, and the buy is blocked if it has fallen more than 0.1% since the model saw it. Live prices come from IEX alone, so the check uses both its last trade and its bid and ask, and the buy is also blocked if neither is recent (60 seconds) after waiting up to 10 seconds for a new one. Entries are limit orders, cancelled if not filled within about 10 seconds; each position gets a separate stop order at the broker.
10. **Wrap-up.** Equity snapshot against SPY. After the close: a post-mortem and lesson for each thesis that ended, and a daily summary alert.

### Thesis memory

The bot keeps one **thesis** per stock: the catalyst, why the stock should rise, the horizon (intraday to months), the most it will pay, a target, a stop, and what would prove it wrong. A thesis is reviewed on every run. Revisions are stored as new versions, never edited in place. When a thesis closes, the model writes a post-mortem; its lesson is shown to future drafts and reviews.

### What the model cannot do

The model proposes; code decides. Regardless of what the model answers:

- Long only, whole shares. The main account is paper only (any other Alpaca URL is refused at start-up).
- Position size comes from the risk limits, never from the model.
- A stop must be 1–10% below the entry, and on a held position it can only move up.
- Defaults: 5% of equity per position, 0.5% of equity at risk per trade, 8 positions, 60% invested (30% while SPY is below its 200-day average), 4 entries per day, 1 add per thesis, no entries after a 2% down day or in the last 30 minutes, minimum confidence 0.6, one-day cooldown after a stop-out, an entry's target at least 1.5 times as far above the price as its stop is below it, and at most 3 positions or 35% of equity in one sector.
- When the account is full, the model is shown the holdings and may name one to swap out for a new idea. Code sells it and buys the new stock only if the holding has been held at least 3 trading days, the new thesis's confidence is at least 0.1 higher, no other swap happened that day, and the buy passes every other limit. Those are checked before the sale. If the price falls during the sale, the buy is dropped and the cash waits for the next run. A stock swapped out has the same cooldown as one stopped out.
- Sectors come from Nasdaq's stock screener file (sector and industry for every US listing, one request, no key), tried once a day into the `symbol_sectors` table. If the download fails, the last good copy stays in use and a `sectors.refresh_failed` warning is logged. Nasdaq has refused automated downloads since 2026-12-18, so the copy may be old and miss new listings. A symbol with no known sector is not capped.
- Before drafting a thesis, the model must write the strongest case against the trade (`bearCase`), and pass if that case wins.
- The limits are edited on the dashboard's Settings page and saved in the database; a change applies from the next run and is logged as a `settings.changed` event. Defaults live in `src/risk/settings.ts`. On the first start after upgrading, any `RISK_*` environment variables are copied into the database once and ignored from then on.
- A symbol the model was not given is ignored and logged.

## Setup

Requires [Bun](https://bun.sh) 1.x.

```bash
bun install
cp .env.example .env    # then fill it in
bun run build           # builds the dashboard and typechecks
bun run start           # http://localhost:4108
```

### Environment

`.env.example` lists every variable with its default. The ones you must set:

| Variable | What it is |
|---|---|
| `APCA_API_KEY_ID`, `APCA_API_SECRET_KEY` | Alpaca **paper** keys |
| `CLAUDE_CODE_OAUTH_TOKEN` | For the default `claude-sdk` provider. Create it with `claude setup-token`; calls then run on your Claude subscription. Do not set `ANTHROPIC_API_KEY`: the bot refuses to start with it, because it would bill an API account instead. |
| `DRY_RUN` | `true` (default) runs and logs the whole pipeline but sends no orders. `false` sends orders to the paper account. |

To use OpenRouter instead, set `LLM_PROVIDER=openrouter` with `OPENROUTER_API_KEY`, `OPENROUTER_MODEL_CHEAP` and `OPENROUTER_MODEL_STRONG`. `LLM_FALLBACK_PROVIDER` names a second provider to try when a call to the first fails.

Optional: `GOTIFY_SERVER_URL` and `GOTIFY_APP_TOKEN` for push alerts, `SENTRY_DSN` for error reports, `DASHBOARD_PASSWORD` for HTTP Basic auth on the dashboard and API, `EXCLUDE_SYMBOLS`, `LOOP_INTERVAL_MINUTES`, `TICK_OFFSET_MINUTES` (default 6). Risk limits are not set here; see the risk section above.

## Trading a second account

The main paper account makes every decision. Other Alpaca accounts, real-money ones included, can follow it (`src/mirror/`). None is configured by default.

How a follower works, at the end of each run's trading step:

- **Buys:** it follows only buys that filled in the main account in that run. It never buys into positions the main account already held.
- **Sells:** it follows exits and trims. If it misses an exit, it sells on the next run because the main position is closed.
- **Own limits:** orders go through the same risk engine with the account's own limits, starting from the code defaults. Size, stops, fills, daily loss limit and kill switch are all its own, so the two accounts will differ.
- **Allocation:** `MIRROR_<ID>_ALLOCATION_USD` is treated as a separate pot. Sizing, the loss limit and returns are measured against it. Cash is capped by it and by what the account can buy without margin.
- **Your own holdings:** stocks and orders the bot did not place are never sold, cancelled or adopted. A symbol you already hold is skipped.
- **Own database:** `DATA_DIR/mirror-<id>.db`, same schema. A failure is logged and alerted once, and does not fail the main run.

Two locks must both be open before a follower sends an order: `MIRROR_<ID>_MODE=on` (which also requires `DASHBOARD_PASSWORD`), and the account's own switch on the dashboard, which starts off. `DRY_RUN=true` overrides both. In `dry-run` mode it logs the entries it would size; it holds nothing, so it logs no exits.

Known limits:

- If the main account's run fails (for example its API is down), followers do nothing that run. Their stops stay at the broker.
- Turning off a follower's switch blocks its exits and stop changes too. Turning off only the main account stops new follower buys, but followers can still sell.
- If a position disappears from the main account by hand, the follower keeps its shares and stop and alerts you daily.
- Dividends, fees and stock splits are not reflected in a follower's figures. After a split, check the position by hand.
- Setting `MODE=off` or removing an account stops all management of it. Close its positions first.

### Order recovery and risk limits

The bot records a client order ID before submission. It checks unresolved submissions against the broker, waits for cancellations to settle, and checks the shares still held before restoring protection. A broker outage can prevent recovery. A `stop.unverified` or `stop.rejected` alert needs an immediate check of positions and open orders.

Sizing uses the highest permitted fill price. A daily loss breach observed during regular hours blocks entries and adds for that account through the rest of the Eastern trading date, even if equity recovers. Exits and protective stops remain available. Post-mortems use recorded fills including trims and adds, before fees. Missing fill timestamps fall back to the time the bot observed the fill.

See [historical replay and model scheduling](docs/replay-and-review-experiments.md) for export instructions, paper ledger verification, policy simulations and the repeat-draft audit. Run `bun run replay FILE` for an offline simulation. The running trader defaults to `DRAFT_COOLDOWN=observe`, which logs potential savings and still runs every draft and review.

## Development

```bash
bun test                # unit and pipeline tests; none of them touches the network
bun run typecheck
bun run dev             # server with reload
bun run dev:dashboard   # Vite dev server on :5173, proxying /trpc to the server
```

Scripts:

| Script | What it does |
|---|---|
| `bun run scripts/tick.ts` | One real run against the paper account with orders forced off. Prints the run summary and event counts. |
| `bun run scripts/llm-smoke.ts` | One cheap model call through the configured provider. Proves the credentials work. |
| `bun run scripts/seed-demo.ts <db path>` | Fills a fresh database with demo data for working on the dashboard. Start the server against it with `DATA_DIR=<its folder> DRY_RUN=true`. |

## Dashboard

- **Overview.** The bot's return against holding SPY since its first run, positions with their theses, and the kill switch.
- **Theses.** Watching, active and closed. Each thesis shows its versions, every review with a link to the model call behind it, the news it cites, its orders and its post-mortem.
- **Runs.** Every run with its event timeline. Any model call opens with its full prompts and raw answer.
- **Log.** The audit log, filterable by type, level, symbol and period, plus model usage and cost.
- **Settings.** The running configuration (no secrets), database size, the kill switch and "Run now".

The **kill switch** stops all orders, including stops, while runs keep going and keep logging. Positions already held keep the stop orders they have at the broker.

## Logging

Every action is an **event** row (`events` table) and a JSON line on stdout. Every model call is stored in full (`llm_calls`): both prompts, the raw answer, tokens, cost and latency. Events, model calls, news, thesis versions, reviews, lessons and equity snapshots are append-only. The database is one SQLite file, `DATA_DIR/trader.db`.

With `SENTRY_DSN` set, problems also go to Sentry (`src/monitoring.ts`): crashes, failed starts, every event at level `error` (failed runs, refused orders, scheduler errors), internal API errors, and model calls that failed after their retry (once per type per run). Every event is also sent as a Sentry log, every run is a trace with its model calls (model, tokens and duration, not the prompts), and in production the scheduler checks in every 15 minutes so Sentry can alert when the bot goes silent. Request headers, outgoing URLs and console output are left out on purpose, because they can carry the dashboard password and the Gotify token. The release is the deployed commit (`GIT_REV`, set by Dokku).

## Deploying to Dokku

The app runs as one container and needs a persistent directory for the database.

```bash
# once, on the server
sudo mkdir -p /var/lib/dokku/data/storage/stock-trader
dokku storage:mount stock-trader /var/lib/dokku/data/storage/stock-trader:/app/data
dokku ps:scale stock-trader web=1

# from this repo
./deploy-env-to-dokku.sh --no-restart      # pushes .env to the app's config
git push dokku <branch>:main
```

`deploy-env-to-dokku.sh` sends the variables over ssh straight into `dokku config:set`; nothing is written to a file on the server. It refuses to push `DRY_RUN=false` unless you pass `--live`, so a local `.env` set up for live trading cannot switch the server over by accident. Keep `DRY_RUN=true` for the first day.

On a stop signal the bot stops scheduling and waits up to five minutes for a run under way to finish. Docker must allow that long, once, on the server:

```bash
dokku ps:set stock-trader stop-timeout-seconds 330
```

After a deploy:

```bash
curl https://<app-url>/healthz                              # {"ok":true}
dokku run stock-trader bun run scripts/llm-smoke.ts         # "ok": true
dokku logs stock-trader -t                                  # the event stream
```

Then watch the Runs page: the next scheduled slot should produce a run with status `ok` and stored model calls. Set `DRY_RUN=false` only after a clean dry-run day, with `./deploy-env-to-dokku.sh --live`.

Keep the app on a private network such as Tailscale. Set `DASHBOARD_PASSWORD` if anything else can reach it.
