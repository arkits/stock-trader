# Historical replay and model scheduling

## Running the experiments

Run these commands from the repository root. The export uses the repo's read-only dashboard SQL helper, Bun, Bash, jq, curl and Alpaca SIP data. Set the same dashboard and Alpaca credentials as the running paper account. Dates are inclusive. Start with a closed interval and a flat account. The optional ledger also reads paper activities and portfolio history. With existing inventory, use `--cash 10000` in place of `--ledger` to simulate a new account with no positions or watches.

```sh
file=data/replay-2026-12-11.json
bun run replay:export 2026-12-11 2026-12-18 "$file" --ledger
bun run replay "$file" --mode ledger
bun run replay "$file" --mode audit
bun run replay "$file" --mode recorded
bun run replay "$file" --risk '{"trailAtrMultiple":2}'
bun run replay "$file" --exclude-analyst
bun run replay "$file" --mode momentum
bun run replay "$file" --fill touch --slippage-bps 5 --fee-bps 1
bun run replay "$file" --fill partial
bun run replay "$file" --cooldown enforce
```

The export refuses to overwrite a file. Archives contain private account information, news and decisions. Keep them in the ignored `data/` directory. Export again after fees settle. A ledger mismatch exits nonzero. The importer supports whole-share long trades and fees. Deposits, dividends, splits and other adjustments require separate accounting. A missing next-minute SPY price gives a null benchmark.

All replay modes use local data. Only `fresh` sends prompts to the configured model provider and can incur charges. Run it explicitly, for example `bun run replay "$file" --mode fresh --max-calls 2500`. The number is a ceiling on model requests, including reviews and drafts. Provider fallback and application-level retries are disabled. A provider may perform multiple internal turns. The simulator stops before a batch that might exceed the budget and reports no partial return. Calls already made can still cost money. Fresh decisions can reflect model knowledge of historical outcomes. Use sessions after the model's knowledge cutoff for prospective validation.

### Reading the output

- **Ledger** rebuilds cash and holdings from paper fills, deducts fees, marks remaining shares at the last daily close and reconciles to Alpaca's ending equity. It separately prices the same buys and proportional sales in fractional SPY at the following minute's adjusted open.
- **Audit** holds the original portfolio fixed. It runs the repeat-draft filter against actual prompts and counts the outcomes and known costs of flagged calls. The sale signal comes from recorded risk events. A missing price for a model call increments `unpriced`.
- **Recorded** is the default. It runs archived answers through the current schemas, thesis store, risk settings, exit rules, trailing stops, order execution and reconciliation in memory. The run's risk settings apply, with current defaults for missing fields and optional validated overrides. Reviews require the same symbol, creation time, catalyst, status, quantity and add count. Missing or incompatible answers are counted in `divergences` and propose no action. Deterministic protections continue. A changed stop or portfolio can still influence how a model would have answered. Treat divergent results as execution diagnostics.
- **Momentum** uses the same shortlist. It requests an intraday entry above the opening range with positive relative performance against SPY and relative volume of at least 1.5. It uses one ATR for the stop, bounded by the risk settings, with a 3% fallback. The regular risk, stop and closing rules apply. The optional analyst exclusion is a headline keyword heuristic that requires every available headline to match.
- **Fresh** builds new prompts from the simulated portfolio, review history, timestamped snapshots and news visible in that run. Missing snapshots for a simulated holding use completed minutes and prior daily bars. No original answer or future lesson is included.

The policy modes freeze the draft shortlist and reuse the original decision timing, rounded up to the next minute. They skip discovery, triage, postmortems, external alerts and mirrors. Only logged headlines are available. Sector classification comes from the export-time cache. The archive covers completed and partial runs, so it cannot reconstruct omitted sessions or missing historical quotes.

The last completed minute supplies the risk price. A buy fills at the next open if permitted by its limit. `touch` also allows a fill at the limit when the minute low reaches it. `partial` fills half the eligible whole shares, rounded up. These are sensitivity cases for a ten-second order. The simulator cannot identify the exact fill time, spread, queue position or cancellation latency from minute bars. Stops use the lower of the stop and the bar open, adjusted for slippage. A market sale waits for a print or session expiry. Missing bars carry the last mark and are counted. Drawdown, exposure, peak single-symbol weight and daily equity use minute marks before estimated fees. Estimated fees are charged to reported net P&L based on turnover. Both slippage and fees default to zero.

### Repeat drafts in the running trader

`DRAFT_COOLDOWN=observe` is the default. Every draft still runs. The trader emits `draft.would_skip` with the previous call ID, age, actual decision, entry proposal and reported cost when available. `off` clears tracking. Explicit `enforce` suppresses matching drafts and logs `draft.skipped`. Each baseline lasts at most an hour from the retained pass. A flagged pass never moves the deadline. A changed regime, new headlines, a breakout crossing, missing inputs, an open slot, a proposed sale, a non-trading run or a final tick allows a new draft. All held-position and watch reviews still run.

Use this query on the dashboard to check whether flagged drafts ever produce a thesis or immediate entry. Check the resulting thesis and later orders before enabling suppression.

```sql
select json_extract(data, '$.decision') as outcome,
       count(*) as flagged,
       sum(coalesce(json_extract(data, '$.enterNow'), 0)) as proposed_entries,
       round(sum(json_extract(data, '$.costUsd')), 2) as estimated_usd
from events
where type = 'draft.would_skip'
group by outcome
```

On the Dec 11–18 sample, the implemented audit flagged 70 of 328 drafts. All 70 passed, with $4.35 of recorded model cost. The earlier exploratory filter below had fewer safeguards. The ledger reproduced all 57 fills and the $10,422.31 ending equity. The recorded-policy replay encountered 900 incompatible, missing or unusable reviews after the simulated account took different trades. That limits the conclusions available from parameter sweeps on these sessions.

## C. How much did stock selection contribute?

For Dec 11–18, 2026, the paper account gained $422.31 after $0.26 in fees. A $10,000 SPY holding from the prior close gained about $373. The comparison below isolates timing more closely.

I used the 57 Alpaca fill activities in transaction order. For each buy, a simulated account spent the same dollars on fractional SPY. For a trim or exit, it sold the same fraction of that symbol's SPY holding. It kept unused cash idle. I priced each transaction at the next minute's adjusted SIP open, then marked the remaining units at the Dec 18 adjusted close of $727.39. This comparison assumes no SPY fees or slippage.

| Paper trades | Actual gross P&L | SPY with matched trades | Difference |
|---|---:|---:|---:|
| Seven closed positions | −$198.23 | −$8.10 | −$190.13 |
| Eight positions still held | +$620.80 | +$392.86 | +$227.94 |
| Total before fees | +$422.57 | +$384.77 | +$37.80 |

Rows use independent rounding. The paper account finished $37.54 ahead after fees. Moving the SPY reference back to the start of the fill minute gives $34.40 instead. That earlier minute open can predate the decision, so it is only a sensitivity check. The difference includes sector and volatility exposure. Six sessions with changing bot versions give little evidence of repeatability.

### Design goals and remaining work

1. Capture each run's inputs at the time they become available. Include code revision, settings, account, session calendar, tradable universe, sectors, movers, raw market evidence with timestamps, news ingestion times, and model requests and responses. Existing logs support partial reconstruction. They lack exact historical quotes and every screened candidate.
2. Inject a simulated clock, isolated in-memory database, recorded market data and broker into the run handler. Disable all network access, external alerts and mirrors. Advance time through model latency and broker responses. Rebuild unfinished daily bars using only observations available at that instant. Load only lessons written before the decision.
3. Start with order and position reconciliation. Replay recorded fills, verify cash and share counts after every event, and reproduce the final broker equity to the cent. Then replay proposals through the risk engine. Stop reusing recorded model answers if a changed position or thesis makes their inputs incompatible. Count and report those divergences.
4. For new policy runs, use the next executable quote, simulate partial fills and cancel latency, and handle gaps through stops. A one-minute bar cannot establish whether a ten-second limit order would fill. Report optimistic and pessimistic cases for ambiguous fills.
5. Compare the current aggressive settings against matched SPY, a rule-based momentum strategy using the same candidate set, and a version that excludes analyst-only catalysts. Hold execution assumptions constant. Freeze parameters before evaluating subsequent sessions. Report drawdown, exposure, turnover, gross and net P&L, stop slippage, and concentration by symbol and day.

## D. Which calls could be skipped?

The six sessions included 328 draft calls and 1,638 completed thesis reviews. Across the 1,368 completed cheap reviews, 1,289 kept the thesis with no action. Yet all five filled model exits and the one filled trim came from cheap reviews. The two other full exits were broker stops. A quiet price alone is a poor reason to skip a review.

I tested two hypothetical filters in timestamp order. Each uses the last retained call for its symbol or thesis. Skipping a call does not reset the timer.

| Filter | Historical calls flagged | Recorded output among those calls | Estimated model cost |
|---|---:|---|---:|
| Repeat drafts | 76 of 328 | All 76 passed | $4.67 |
| Quiet reviews | 242 of 1,638 | 241 unchanged, one watch retired | $0.63 |

Cost is the sum of recorded cost estimates. A subscription bill may stay unchanged. These filters inspect the actual decisions that would have been omitted. Later decisions could change in a full simulation.

**Repeat drafts.** Both calls were ordinary ticks with all position slots occupied. The prior call passed less than an hour ago. Require identical headline IDs and regime, the same side of the opening-range high, less than 0.5% price change, and less than 20% relative change in relative volume. Of the 76 matches, 70 occurred on the last two days.

**Quiet reviews.** Require a cheap tick review with no new headlines and a prior keep with no action in the same session and thesis status. Keep the final tick and reviews due today. Flag reviews less than 59 minutes apart with a move under 0.5%, price over 1% above the entry ceiling, over 3% above the stop, and over 3% below the target.

**First production experiment.** Log hypothetical repeat-draft skips while continuing to run every call. Compare the actual outcome with the flag, including time to entry and missed opportunities. Clear the flag when capacity opens, an exit is proposed, news changes, volume accelerates, a level is crossed or data is missing. Validate on fresh sessions before enabling suppression. Continue all held-position reviews, reconciliation, exits, loss checks and trailing stops on schedule.
