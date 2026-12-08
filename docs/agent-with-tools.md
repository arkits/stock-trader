# Agent with tools: a later trial

Date: 2026-12-07
Status: not built. Written down so it can be tried once the fixed pipeline has run cleanly for at least two weeks.

## What it is

The bot's first version uses a fixed pipeline: code gathers the data, and the model is asked fixed questions about it. In this alternative, each run hands an AI agent a set of tools and lets it decide what to look into before it proposes trades.

The difference is who chooses what to read. In the pipeline, code chooses. Here, the model chooses.

## Why try it

- It can chase a lead the pipeline never fetched, for example pulling a competitor's news after reading a headline about a supplier.
- It can spend more effort on a hard case and almost none on an obvious one.
- It is the natural place for deeper research when opening a new thesis.

## Why it was not built first

- Cost and run time vary from run to run and are hard to bound.
- Two runs on the same inputs can take different paths, which makes comparison and debugging harder.
- There are more ways for it to fail while unattended.

## How it plugs in

The pipeline version already has the seam. Deciding is behind one interface:

```ts
interface Decider {
  decide(ctx: RunContext): Promise<Intent[]>
}
```

The agent is a second implementation of `Decider`. Everything around it stays the same: the scheduler, reconcile, the risk engine, execution, the event log, the thesis tables and the dashboard. The agent emits the same `Intent` objects, and the risk engine sizes or rejects them exactly as it does for the pipeline.

## Tools the agent would get

| Tool | Does |
|---|---|
| `search_news` | News for a symbol or keyword within a time window |
| `get_signals` | The computed signal snapshot for a symbol |
| `get_bars` | Price history for a symbol and timeframe |
| `get_market_context` | SPY, QQQ, IWM and overall market state |
| `list_theses` | Open theses with their latest review |
| `read_thesis` | One thesis with its versions, reviews and linked news |
| `write_thesis` | Create a thesis or write a new version |
| `read_lessons` | Lessons from closed theses, by symbol or most recent |
| `get_portfolio` | Positions, cash, exposure, open orders |
| `propose_intent` | Propose enter, add, trim or exit for a thesis |

There is deliberately no tool that places an order. `propose_intent` is the only way to act, and it goes to the risk engine.

## Building it

The Claude Agent SDK is the intended harness, since the bot already uses it as an LLM provider. The tools above would be defined as in-process custom tools and the SDK's built-in file and shell tools turned off. The exact SDK calls for custom tools should be checked against its current documentation when this is built.

## Guardrails

- **Budget per run:** a cap on turns, on cost, and on wall-clock time. Hitting any cap ends the run with whatever intents were proposed so far.
- **No built-in tools:** no file access, no shell, no web access beyond the tools listed.
- **Untrusted input:** news text is data. The risk engine bounds what any proposal can do, whatever the agent was persuaded of.
- **Every thesis still reviewed:** code checks after the run that each open thesis received a review; any that did not are reviewed by the pipeline decider.
- **Logging:** each tool call and its result is an event, and each model turn is stored, so a run can be replayed step by step.

## How to trial it

1. **Shadow mode.** For two weeks, the agent runs alongside the pipeline on every tick. Its intents are logged and not executed. The dashboard shows where the two disagreed.
2. **Compare.** For each disagreement, look at what happened to the price afterwards. Also compare cost per run, run time and failure rate.
3. **Split.** If the agent looks at least as good, give it a share of new theses (for example every second one) with real paper orders, and compare closed-thesis results over a month.

## What to measure

- Return per closed thesis, against SPY over the same period, for each decider.
- Share of entries that hit their stop.
- Cost and time per run, and how much they vary.
- Runs that hit a budget cap or failed.
- Cases where the agent found something the pipeline's snapshot did not contain.

## A smaller first step

Before replacing the whole decider, use the agent only for drafting a new thesis. Reviews stay on the pipeline. Drafting is where extra research helps most, it happens a few times a day at most, and a bad draft still has to pass the risk engine.
