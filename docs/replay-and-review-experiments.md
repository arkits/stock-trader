# Historical replay and model scheduling

## C. How much did stock selection contribute?

For Dec 11–18, 2026, the paper account gained $422.31 after $0.26 in fees. A $10,000 SPY holding from the prior close gained about $373. The comparison below isolates timing more closely.

I used the 57 Alpaca fill activities in transaction order. For each buy, a simulated account spent the same dollars on fractional SPY. For a trim or exit, it sold the same fraction of that symbol's SPY holding. It kept unused cash idle. I priced each transaction at the next minute's adjusted SIP open, then marked the remaining units at the Dec 18 adjusted close of $727.39. This comparison assumes no SPY fees or slippage.

| Paper trades | Actual gross P&L | SPY with matched trades | Difference |
|---|---:|---:|---:|
| Seven closed positions | −$198.23 | −$8.10 | −$190.13 |
| Eight positions still held | +$620.80 | +$392.86 | +$227.94 |
| Total before fees | +$422.57 | +$384.77 | +$37.80 |

Rows use independent rounding. The paper account finished $37.54 ahead after fees. Moving the SPY reference back to the start of the fill minute gives $34.40 instead. That earlier minute open can predate the decision, so it is only a sensitivity check. The difference includes sector and volatility exposure. Six sessions with changing bot versions give little evidence of repeatability.

### Replay design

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
