// Fills a scratch database with demo data so the dashboard can be checked without waiting for real runs.
//   bun run scripts/seed-demo.ts /path/to/scratch/trader.db
// Refuses to write into a database that already has runs.
import { openDb } from "../src/db";
import { equitySnapshots, llmCalls, news, newsSymbols, orders, runs } from "../src/db/schema";
import { setSetting } from "../src/db/settings";
import { createEventLog } from "../src/log/events";
import { closeThesis, createThesis, insertLesson, markEntered, recordReview, reviseThesis } from "../src/thesis/store";
import type { ThesisFields } from "../src/thesis/types";

const path = process.argv[2];
if (!path) {
  console.error("usage: bun run scripts/seed-demo.ts <database path>");
  process.exit(1);
}
const db = openDb(path);
if (db.select({ id: runs.id }).from(runs).limit(1).get()) {
  console.error(`${path} already has runs; seed a fresh file instead.`);
  process.exit(1);
}

const MIN = 60_000;
const DAY = 86_400_000;
const now = new Date();
/** The 14:30 UTC open of the weekday `back` sessions before today (0 = the most recent weekday). */
function sessionOpen(back: number): Date {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 14, 30));
  let left = back;
  for (;;) {
    const weekday = d.getUTCDay() !== 0 && d.getUTCDay() !== 6;
    if (weekday && d.getTime() <= now.getTime() && left-- === 0) return d;
    d.setTime(d.getTime() - DAY);
  }
}
const at = (back: number, minutesAfterOpen: number) => new Date(sessionOpen(back).getTime() + minutesAfterOpen * MIN);
const iso = (d: Date) => d.toISOString();

// A small deterministic generator, so every seed looks the same.
let seed = 42;
const rand = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296 - 0.5) * 2;

// Benchmark and a week of equity snapshots, one every 15 minutes of each session.
const START_EQUITY = 100_000;
const START_SPY = 600;
setSetting(db, "benchmark_start", iso(at(4, 0)));
setSetting(db, "benchmark_spy_price", String(START_SPY));
setSetting(db, "benchmark_equity", String(START_EQUITY));
let equity = START_EQUITY;
let spy = START_SPY;
for (let back = 4; back >= 0; back--) {
  for (let m = 0; m <= 390; m += 15) {
    const ts = at(back, m);
    if (ts.getTime() > now.getTime()) break;
    db.insert(equitySnapshots).values({ ts: iso(ts), equity: Math.round(equity * 100) / 100, cash: equity * 0.7, invested: equity * 0.3, spyPrice: Math.round(spy * 100) / 100 }).run();
    equity *= 1 + rand() * 0.0012 + 0.00012;
    spy *= 1 + rand() * 0.001 + 0.00005;
  }
}

// News.
const headlines: Array<[number, string, string, string]> = [
  [9001, "AAPL", "Apple raises services outlook after record quarter", "Management lifted full-year services growth guidance to the mid-teens and announced a larger buyback."],
  [9002, "AAPL", "Analysts lift Apple targets on services margin", "Three brokers raised price targets, citing a higher-margin mix."],
  [9003, "CRWD", "CrowdStrike wins federal contract expansion", "The agency deal extends coverage to 400,000 additional endpoints over three years."],
  [9004, "DELL", "Dell guides AI server revenue above consensus", "Backlog for AI-optimized servers rose 40% from the prior quarter."],
  [9005, "DELL", "Dell supplier reports easing component constraints", "Lead times for accelerators are down to eight weeks."],
];
for (const [id, symbol, headline, summary] of headlines) {
  const createdAt = iso(at(id === 9002 ? 2 : 3, id % 5 * 12));
  db.insert(news).values({ id, createdAt, headline, summary, source: "benzinga", url: `https://example.com/news/${id}`, symbols: [symbol], ingestedAt: createdAt, runId: 1 }).run();
  db.insert(newsSymbols).values({ newsId: id, symbol }).run();
}

// Runs.
const run = (kind: "premarket" | "tick" | "postclose", when: Date, status: "ok" | "partial" | "failed", summary: Record<string, unknown> | null, error: string | null = null) =>
  db.insert(runs).values({
    kind, scheduledFor: iso(when), startedAt: iso(when), finishedAt: iso(new Date(when.getTime() + 47_000)), status, canTrade: kind === "tick", summary, error,
  }).returning({ id: runs.id }).get().id;
const summary = (over: Record<string, unknown>) => ({
  newsInserted: 0, candidates: 0, reviews: 0, drafts: 0, intents: 0, ordersSubmitted: 0, rejections: 0, llmCalls: 0, llmFailures: 0, gate: "open", equity: START_EQUITY, ...over,
});
const firstRun = run("tick", at(3, 30), "ok", summary({ newsInserted: 412, candidates: 3, drafts: 3, intents: 2, ordersSubmitted: 3, rejections: 1, llmCalls: 4 }));
const failedRun = run("tick", at(2, 45), "failed", null, "Alpaca 503: service unavailable");
const reviewRun = run("tick", at(1, 60), "partial", summary({ newsInserted: 96, reviews: 2, intents: 1, ordersSubmitted: 1, llmCalls: 3, llmFailures: 1 }));
const closeRun = run("postclose", at(1, 400), "ok", summary({ newsInserted: 31, reviews: 2, llmCalls: 3, gate: "run_no_trade" }));

// Model calls.
const SYSTEM = "You are the analyst inside an automated trading bot. It trades US stocks on a paper account and acts on news.\n\nTask: review one open thesis against what has happened since the last review.";
const call = (runId: number, when: Date, purpose: string, tier: "cheap" | "strong", symbol: string | null, thesisId: number | null, parsed: unknown, ok = true) =>
  db.insert(llmCalls).values({
    runId, ts: iso(when), provider: "claude-sdk", model: tier === "strong" ? "claude-opus-5-5" : "claude-haiku-5-5", tier, purpose, symbol, thesisId,
    systemPrompt: SYSTEM, userPrompt: JSON.stringify({ now: iso(when), symbol, note: "demo prompt: the real one carries the thesis, news, signals and lessons" }, null, 2),
    rawResponse: ok ? JSON.stringify(parsed, null, 2) : null, parsed: ok ? parsed : null, ok, error: ok ? null : "timeout: no answer within 120s",
    inputTokens: ok ? (tier === "strong" ? 6200 : 9400) : null, outputTokens: ok ? (tier === "strong" ? 410 : 620) : null,
    costUsd: ok ? (tier === "strong" ? 0.048 : 0.011) : null, latencyMs: ok ? (tier === "strong" ? 14_200 : 3_900) : 120_000,
  }).returning({ id: llmCalls.id }).get().id;

const fields = (over: Partial<ThesisFields>): ThesisFields => ({
  catalyst: "", newsIds: [], rationale: "", horizon: "days", reviewBy: iso(new Date(now.getTime() + 7 * DAY)).slice(0, 10), entryMaxPrice: 0, targetPrice: 0,
  stopPrice: 0, invalidation: [], confidence: 0.7, ...over,
});

// Active thesis: three versions and several reviews.
const triageCall = call(firstRun, at(3, 30), "triage", "cheap", null, null, { items: [{ symbol: "AAPL", material: true, direction: "bullish", novelty: "new", reason: "Guidance raise" }] });
const aapl = createThesis(db, {
  symbol: "AAPL", runId: firstRun, catalystPrice: 231.4, now: at(3, 31),
  fields: fields({
    catalyst: "Apple raised its full-year services growth outlook to the mid-teens and enlarged the buyback.", newsIds: [9001],
    rationale: "Services carry roughly twice the margin of hardware, so the raise lifts earnings estimates more than revenue. The stock is up 1.8% on it, well short of the estimate change.",
    horizon: "weeks", entryMaxPrice: 233, targetPrice: 252, stopPrice: 221,
    invalidation: ["Guidance is walked back", "Shares close below the pre-announcement price", "Services growth is attributed to a one-off"], confidence: 0.68,
  }),
});
const aaplDraft = call(firstRun, at(3, 31), "thesis.draft", "strong", "AAPL", aapl.id, { decision: "thesis", enterNow: true, reason: "Specific catalyst with room left" });
markEntered(db, aapl.id, { price: 231.8, qty: 21, now: at(3, 32) });
const order = (thesisId: number, runId: number, symbol: string, role: "entry" | "stop" | "exit", qty: number, price: number, when: Date, status = "filled") =>
  db.insert(orders).values({
    clientOrderId: `r${runId}-t${thesisId}-${role}`, alpacaOrderId: `demo-${thesisId}-${role}`, thesisId, runId, symbol, side: role === "entry" ? "buy" : "sell", role,
    type: role === "entry" ? "limit" : role === "stop" ? "stop" : "market", qty, limitPrice: role === "entry" ? price : null, stopPrice: role === "stop" ? price : null,
    status, submittedAt: iso(when), filledAt: status === "filled" ? iso(new Date(when.getTime() + 2000)) : null, filledQty: status === "filled" ? qty : 0,
    filledAvgPrice: status === "filled" ? price : null,
  }).run();
order(aapl.id, firstRun, "AAPL", "entry", 21, 231.8, at(3, 32));
order(aapl.id, firstRun, "AAPL", "stop", 21, 221, at(3, 32), "accepted");

const review = (thesisId: number, runId: number, when: Date, r: { tier: "cheap" | "strong"; price: number; verdict: "keep" | "revise" | "retire"; action: "none" | "enter" | "add" | "trim" | "exit"; whatChanged: string; reason: string; confidence: number; version: number; resultingVersion?: number; symbol: string }) => {
  const llmCallId = call(runId, when, "thesis.review", r.tier, r.symbol, thesisId, { verdict: r.verdict, action: r.action, reason: r.reason });
  recordReview(db, {
    thesisId, runId, versionReviewed: r.version, tier: r.tier, price: r.price, verdict: r.verdict, action: r.action, trimFraction: null,
    whatChanged: r.whatChanged, reason: r.reason, confidence: r.confidence, resultingVersion: r.resultingVersion ?? null, llmCallId,
  }, when);
  return llmCallId;
};
reviseThesis(db, aapl.id, { stopPrice: 225, confidence: 0.72, newsIds: [9001, 9002] }, reviewRun, at(2, 60));
review(aapl.id, reviewRun, at(2, 60), { symbol: "AAPL", tier: "strong", price: 236.2, verdict: "revise", action: "none", version: 1, resultingVersion: 2, confidence: 0.72, whatChanged: "Three brokers raised targets; price +1.9% since entry.", reason: "Follow-through confirms the read. Raising the stop to lock in the entry." });
review(aapl.id, reviewRun, at(1, 15), { symbol: "AAPL", tier: "cheap", price: 237.1, verdict: "keep", action: "none", version: 2, confidence: 0.72, whatChanged: "Nothing new; price drifting higher on average volume.", reason: "Thesis intact, no reason to act." });
reviseThesis(db, aapl.id, { targetPrice: 258, stopPrice: 229, rationale: "Services carry roughly twice the margin of hardware, so the raise lifts earnings estimates more than revenue. Estimates have now moved up 4%; the stock has moved 3%." }, reviewRun, at(1, 60));
const aaplReview = review(aapl.id, reviewRun, at(1, 60), { symbol: "AAPL", tier: "strong", price: 239.4, verdict: "revise", action: "none", version: 2, resultingVersion: 3, confidence: 0.74, whatChanged: "Consensus estimates revised up 4% since the announcement.", reason: "The estimate change is larger than first assumed. Target and stop both move up." });
review(aapl.id, closeRun, at(1, 400), { symbol: "AAPL", tier: "cheap", price: 240.2, verdict: "keep", action: "none", version: 3, confidence: 0.74, whatChanged: "Closed near the high of the day.", reason: "Holding overnight; the stop at the broker covers the gap risk." });

// Watching thesis.
const crwd = createThesis(db, {
  symbol: "CRWD", runId: firstRun, catalystPrice: 412.6, now: at(3, 31),
  fields: fields({
    catalyst: "A federal agency extended its CrowdStrike contract to 400,000 more endpoints over three years.", newsIds: [9003],
    rationale: "The deal is a reference win for the public-sector pipeline. The stock already gapped 4%, so the entry needs a pullback.",
    entryMaxPrice: 405, targetPrice: 440, stopPrice: 388, invalidation: ["Contract value turns out below $50M", "Gap fills on heavy volume"], confidence: 0.61,
  }),
});
call(firstRun, at(3, 31), "thesis.draft", "strong", "CRWD", crwd.id, { decision: "thesis", enterNow: false, reason: "Good catalyst, extended price" });
review(crwd.id, closeRun, at(1, 400), { symbol: "CRWD", tier: "cheap", price: 414.9, verdict: "keep", action: "none", version: 1, confidence: 0.6, whatChanged: "Price is holding the gap; no pullback yet.", reason: "Still above the entry price. Keep watching." });

// Closed thesis with a post-mortem.
const dell = createThesis(db, {
  symbol: "DELL", runId: firstRun, catalystPrice: 131.2, now: at(3, 31),
  fields: fields({
    catalyst: "Dell guided AI server revenue above consensus on a 40% larger backlog.", newsIds: [9004, 9005],
    rationale: "Backlog converts to revenue within two quarters and supply constraints are easing, so the guide looks achievable.",
    entryMaxPrice: 132.5, targetPrice: 138, stopPrice: 126.5, invalidation: ["Backlog growth is one customer", "Component lead times lengthen again"], confidence: 0.66,
  }),
});
call(firstRun, at(3, 31), "thesis.draft", "strong", "DELL", dell.id, { decision: "thesis", enterNow: true, reason: "Guide above consensus with supply easing" });
markEntered(db, dell.id, { price: 131.9, qty: 37, now: at(3, 32) });
order(dell.id, firstRun, "DELL", "entry", 37, 131.9, at(3, 32));
order(dell.id, firstRun, "DELL", "stop", 37, 126.5, at(3, 32), "canceled");
const dellExit = review(dell.id, reviewRun, at(1, 60), { symbol: "DELL", tier: "strong", price: 137.6, verdict: "keep", action: "exit", version: 1, confidence: 0.66, whatChanged: "Price reached the target area two sessions early.", reason: "The move the thesis expected has happened. Taking it." });
order(dell.id, reviewRun, "DELL", "exit", 37, 137.5, at(1, 61));
closeThesis(db, dell.id, "thesis_exit", { exitPrice: 137.5, now: at(1, 61) });
const postmortem = call(closeRun, at(1, 401), "postmortem", "strong", "DELL", dell.id, { lesson: "see lessons" });
insertLesson(db, {
  thesisId: dell.id, symbol: "DELL", createdAt: iso(at(1, 401)), outcome: "win", returnPct: 4.25, vsSpyPct: 3.6, holdingDays: 2.02,
  expected: "The AI server guide would pull estimates up and the stock toward 138 within a couple of weeks.",
  happened: "It reached 137.5 in two sessions on above-average volume and the review sold at the target.",
  lesson: "A guidance raise backed by a named backlog number tends to be repriced within days; set the target for the first leg and take it rather than waiting for the review date.",
});
call(reviewRun, at(1, 60), "thesis.review", "cheap", "CRWD", crwd.id, null, false);

// Events.
const quiet = { out: () => {} };
let log = createEventLog(db, firstRun, { now: () => at(3, 30), ...quiet });
log.emit({ type: "run.started", message: "tick run", data: { kind: "tick", canTrade: true } });
log.emit({ type: "run.preflight", message: "account ok, market open", data: { equity: START_EQUITY, gate: "open" } });
log.emit({ type: "news.ingested", message: "412 new of 412 fetched", data: { inserted: 412, fetched: 412 } });
log.emit({ type: "discovery.filtered", message: "813 symbols with news, 600 screened, 15 to triage", data: { counts: { price: 41, liquidity: 212, held: 0 } } });
log.emit({ type: "triage.result", message: "15 triaged, 3 selected for drafting", data: { selected: ["AAPL", "CRWD", "DELL"], llmCallId: triageCall } });
log.emit({ type: "thesis.created", symbol: "AAPL", thesisId: aapl.id, message: "weeks thesis, confidence 0.68", data: { enterNow: true, llmCallId: aaplDraft } });
log.emit({ type: "thesis.created", symbol: "CRWD", thesisId: crwd.id, message: "days thesis, confidence 0.61", data: { enterNow: false } });
log.emit({ type: "thesis.created", symbol: "DELL", thesisId: dell.id, message: "days thesis, confidence 0.66", data: { enterNow: true } });
log.emit({ type: "risk.approved", symbol: "AAPL", thesisId: aapl.id, message: "enter 21 AAPL limit 232.26", data: { qty: 21, limitPrice: 232.26, riskUsd: 500 } });
log.emit({ type: "order.submitted", symbol: "AAPL", thesisId: aapl.id, message: "entry: buy 21 AAPL", data: { role: "entry", qty: 21 } });
log.emit({ type: "order.filled", symbol: "AAPL", thesisId: aapl.id, message: "bought 21 AAPL @ 231.80", data: { qty: 21, price: 231.8 } });
log.emit({ type: "thesis.entered", symbol: "AAPL", thesisId: aapl.id, message: "entered 21 @ 231.80", data: {} });
log.emit({ type: "order.submitted", symbol: "AAPL", thesisId: aapl.id, message: "stop: stop 21 AAPL @ 221.00", data: { role: "stop", qty: 21 } });
log.emit({ type: "risk.rejected", level: "warn", symbol: "CRWD", thesisId: crwd.id, message: "enter rejected: price above entryMaxPrice", data: { rule: "entry_price" } });
log.emit({ type: "run.finished", message: "ok: 0 reviews, 3 drafts, 3 orders", data: {} });

log = createEventLog(db, failedRun, { now: () => at(2, 45), ...quiet });
log.emit({ type: "run.started", message: "tick run", data: {} });
log.emit({ type: "run.failed", level: "error", message: "Alpaca 503: service unavailable", data: {} });
log.emit({ type: "alert.sent", message: "Run failed", data: {} });

log = createEventLog(db, reviewRun, { now: () => at(1, 60), ...quiet });
log.emit({ type: "run.started", message: "tick run", data: {} });
log.emit({ type: "thesis.reviewed", symbol: "AAPL", thesisId: aapl.id, message: "revise/none: The estimate change is larger than first assumed.", data: { verdict: "revise", action: "none", tier: "strong", resultingVersion: 3, llmCallId: aaplReview } });
log.emit({ type: "thesis.review_failed", level: "warn", symbol: "CRWD", thesisId: crwd.id, message: "timeout: no answer within 120s", data: { tier: "cheap" } });
log.emit({ type: "thesis.reviewed", symbol: "DELL", thesisId: dell.id, message: "keep/exit: The move the thesis expected has happened.", data: { verdict: "keep", action: "exit", tier: "strong", llmCallId: dellExit } });
log.emit({ type: "risk.approved", symbol: "DELL", thesisId: dell.id, message: "exit 37 DELL", data: { qty: 37 } });
log.emit({ type: "order.submitted", symbol: "DELL", thesisId: dell.id, message: "exit: sell 37 DELL", data: { role: "exit", qty: 37 } });
log.emit({ type: "order.filled", symbol: "DELL", thesisId: dell.id, message: "sold 37 DELL @ 137.50", data: { qty: 37, price: 137.5 } });
log.emit({ type: "thesis.closed", symbol: "DELL", thesisId: dell.id, message: "closed: thesis_exit at 137.50", data: { closeReason: "thesis_exit" } });
log.emit({ type: "stop.rejected", level: "error", symbol: "AAPL", thesisId: aapl.id, message: "broker refused the replacement stop: 422 insufficient qty", data: {} });
log.emit({ type: "run.finished", message: "partial: 2 reviews, 0 drafts, 1 orders", data: {} });

log = createEventLog(db, closeRun, { now: () => at(1, 400), ...quiet });
log.emit({ type: "run.started", message: "postclose run", data: {} });
log.emit({ type: "thesis.postmortem", symbol: "DELL", thesisId: dell.id, message: "win: A guidance raise backed by a named backlog number tends to be repriced within days.", data: { outcome: "win", returnPct: 4.25, llmCallId: postmortem } });
log.emit({ type: "summary.daily", message: "Equity $100,412.18, +0.21% on the day. Trades: sold 37 DELL @ 137.50 (exit).", data: { dayPct: 0.21, trades: 1, positions: 1 } });
log.emit({ type: "run.finished", message: "ok: 2 reviews, 0 drafts, 0 orders", data: {} });

console.log(`seeded ${path}: 4 runs, 3 theses (AAPL active, CRWD watching, DELL closed), 5 headlines`);
