# Strategy upgrades to beat SPY

**Why:** the owner's goal is to beat SPY. I reviewed open-source LLM trading bots and published research on short-horizon equity strategies, then brought the ideas that fit this bot's design into it. The model proposes, and code enforces.

## What I looked at

| Source | Idea taken |
|---|---|
| TauricResearch/TradingAgents (arXiv 2412.20138), virattt/ai-hedge-fund | Bull/bear debate before a trade. Here it is a cheap version: a required `bearCase` in the same draft call, not extra agents. |
| Zarattini, Barbon & Aziz, "A Profitable Day Trading Strategy for the U.S. Equity Market" (SSRN 4729284); QuantConnect replication | "Stocks in play" (news plus heavy relative volume) breaking above the opening-range high give the best intraday follow-through. |
| Jegadeesh & Titman momentum; relative-strength practice | Leaders keep leading. The model now sees each stock's 20-day return against SPY's. |
| Post-earnings-announcement drift literature | Beats and guidance raises drift for days to weeks. The prompt asks for longer horizons on these. The anomaly is weak in liquid names, so this is guidance, not a rule. |
| Faber / 200-day moving average studies | Regime filter: SPY under its 200-day average means lower exposure. This cuts drawdowns more than it raises returns. |
| Chandelier exit, breakeven stops (trend-following practice) | Code trails stops, so winners run and gains are locked in. |

## What changed

**Rules in code** (in `src/risk/settings.ts`, editable on the Settings page):
- `trailAtrMultiple` (3): the stop rises to the highest close since entry minus 3 ATRs. See `src/thesis/trailing.ts`.
- `breakevenAtR` (1.5): at 1.5R of profit, the stop rises to the entry price.
- Trailed stops are never lowered, and never set closer than `minStopPct` below the price. They apply only while the market is open, and the broker order is updated in the same run (`ensureStops`).
- `riskOffInvestedPct` (0.3): while SPY is below its 200-day average, the invested cap is the lower of this and `maxInvestedPct`. The `max_invested` rejection names the regime.
- `minRewardRisk` (1.5): an entry is rejected (`reward_risk`) unless the distance to the target is at least 1.5 times the distance to the stop. Adds are exempt.

**Signals** (`src/pipeline/signals.ts`):
- The `market.regime` and SPY's position against its 200-day average.
- `trend.vsSma200Pct` and `trend.rsVsSpy20dPct`.
- `openingRange`, the first 15-minute bar once it has closed, and `vsOpeningRangeHighPct`.
- `price.highSinceEntry`.
- A `market.regime` event is logged every run, and each trailed stop logs `stop.trailed`.

**Prompts:**
- The mandate is now "beat SPY", and the prompt lists what has beaten the market: leaders, stocks in play above their opening range, drift after good news, asymmetry, cutting losers and letting code trail winners, and the regime.
- Drafts must write `bearCase` first.
- Reviews are told that code trails stops, so there's no need to trim only to protect a winner. They're also told to free up capital from laggards that are underperforming SPY.

## Not done, and why
- **Correlation cap.** Not built. The sector cap has been added (see below), using Nasdaq's screener file as the source and the cached copy as the fallback.
- **Catalyst-type tagging with per-type results.** Worth doing next. It needs a schema migration and a few weeks of trades before it means anything.
- **Separate bear agent or debate rounds.** These cost more model calls. Try them if `bearCase` alone doesn't cut bad entries.
- **Backtesting.** The bot has no historical news replay, so these changes are judged forward, on the paper account. Compare `stop.trailed` exits and `reward_risk` rejections in the reflections.

## Sector cap (added 2026-12-11)

- **Source:** the Nasdaq screener download (`api.nasdaq.com/api/screener/stocks?download=true`). It's free, needs no key, and returns sector and industry for about 7,300 US listings in one request. It isn't an official API, so it's read defensively. A file with fewer than 3,000 rows counts as a failure. Class shares are converted from `BRK/B` to `BRK.B`, and preferreds and rows with no sector are dropped.
- **Cache and fallback:** the file is stored in the `symbol_sectors` table and refreshed at most once per ET date (`settings.sectors_fetched_on`). If a download fails, the old copy stays and the next run tries again. A symbol with no known sector is never capped.
- **Rule:** `sector_cap` (`maxPositionsPerSector` 3, `maxSectorPct` 35%). An entry is refused at the position count. Entries and adds are both sized down to the sector's remaining room. Entries approved earlier in the same run count against the cap.
- **Alternatives considered:** SEC EDGAR SIC codes (official, but one request per company and a contact-email User-Agent; the codes are coarse), Finnhub (needs a key, one call per symbol, coarse labels), FMP (250 calls a day is too few).

## Fixes after the first live run (2026-12-11)

- **Regime wording.** The prompt no longer says that risk-off lowers the cap. It tells the model to invest up to `portfolio.targetInvestedPct` in every regime, and to let a weak market change *what* it buys (leaders with a catalyst), not *whether* it buys. This matters because the owner set `riskOffInvestedPct` to 100%. The old wording kept the model in cash anyway.
- **Entry limit kept consistent with reward to risk.** The risk engine checks reward to risk at the price it buys at. A thesis whose `entryMaxPrice` breaks the rule would be rejected near the top of its own range. GKOS, for example, had a target of 288, a stop of 237 and an entry limit of 259, which is only 1.3x at that price. Code now lowers `entryMaxPrice` to `(target + minRewardRisk * stop) / (1 + minRewardRisk)` in three places: on a draft, on a revision, and before each review of a watched thesis. Each change is logged as `thesis.entry_capped`.
- **Whole-share leftover.** No change. Eight slots of 15% add up to 120% of equity, so the cash cap binds first. A slot's unspent change goes to the next position or to an add.
