import { expect, test } from "bun:test";
import type { NewsItem, Position } from "../alpaca/types";
import { openDb } from "../db";
import { news as newsTable, newsSymbols, thesisReviews, thesisVersions } from "../db/schema";
import { createFakeLlm } from "../llm/fake";
import { LlmError, type LlmRequest } from "../llm/types";
import { createEventLog } from "../log/events";
import type { SignalSnapshot } from "../pipeline/signals";
import { NO_MARKET, TEST_FIELDS, TEST_PORTFOLIO, TEST_SESSION, eventsOf, testSnapshot } from "../testing";
import { createThesis, getOpenThesisBySymbol, getThesis, insertLesson, listOpenTheses, markEntered, recordReview } from "../thesis/store";
import type { Thesis } from "../thesis/types";
import { cappedEntryMax, createPipelineDecider } from "./pipeline-decider";
import type { Candidate, RunContext } from "./types";

const t0 = new Date("2026-12-08T14:45:00.000Z");
const now = new Date("2026-12-08T15:00:00.000Z");

type Review = {
  verdict: "keep" | "revise" | "retire"; action: "none" | "enter" | "add" | "trim" | "exit"; trimFraction: number | null; swapFor: string | null;
  whatChanged: string; reason: string; confidence: number; revision: Record<string, unknown> | null;
};
const keep: Review = { verdict: "keep", action: "none", trimFraction: null, swapFor: null, whatChanged: "nothing", reason: "intact", confidence: 0.7, revision: null };
const noRevision = { rationale: null, horizon: null, reviewBy: null, entryMaxPrice: null, targetPrice: null, stopPrice: null, invalidation: null, confidence: null };
const draftThesis = {
  catalyst: "FDA approval", rationale: "New revenue line", horizon: "weeks", reviewBy: "2026-12-22", entryMaxPrice: 51, targetPrice: 60,
  stopPrice: 47, invalidation: ["Label narrower than expected"], confidence: 0.75,
};

function setup() {
  const db = openDb(":memory:");
  const reviews: Record<string, Review | Error> = {};
  const drafts: Record<string, unknown> = {};
  const llm = createFakeLlm((req: LlmRequest<unknown>) => {
    const answer = req.purpose === "thesis.review" ? (reviews[req.symbol!] ?? keep) : drafts[req.symbol!];
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const log = createEventLog(db, 2, { now: () => now });
  const decider = createPipelineDecider({ db, llm, log });
  const snapshots: Record<string, SignalSnapshot> = {};
  const positions: Position[] = [];

  const watch = (symbol: string): Thesis => {
    snapshots[symbol] ??= testSnapshot(symbol, 100);
    return createThesis(db, { symbol, fields: TEST_FIELDS, runId: 1, catalystPrice: 100, now: t0 });
  };
  const hold = (symbol: string): Thesis => {
    const thesis = markEntered(db, watch(symbol).id, { price: 100, qty: 10, now: t0 });
    positions.push({ symbol, qty: 10, avgEntryPrice: 100, marketValue: 1000, currentPrice: 100, unrealizedPlPct: 0 });
    return thesis;
  };
  const reviewed = (thesis: Thesis) =>
    recordReview(db, {
      thesisId: thesis.id, runId: 1, versionReviewed: 1, tier: "strong", price: 100, verdict: "keep", action: "none", trimFraction: null,
      whatChanged: "first look", reason: "fine", confidence: 0.7, resultingVersion: null, llmCallId: 1,
    }, t0);
  const addNews = (symbol: string, ingestedAt: Date, id = 500): NewsItem => {
    const item = { id, createdAt: ingestedAt.toISOString(), headline: `${symbol} wins contract`, summary: "details", source: "benzinga", url: "https://x", symbols: [symbol] };
    db.insert(newsTable).values({ ...item, ingestedAt: ingestedAt.toISOString(), runId: 2 }).run();
    db.insert(newsSymbols).values({ newsId: id, symbol }).run();
    return item;
  };
  const decide = (candidates: Candidate[] = []) => {
    const ctx: RunContext = {
      runId: 2, slot: { kind: "tick", scheduledFor: now.toISOString(), canTrade: true, isLastTick: false }, now, session: TEST_SESSION,
      account: { equity: 100_000, lastEquity: 100_000, cash: 100_000, tradingBlocked: false }, positions, openTheses: listOpenTheses(db),
      candidates, snapshots, market: { ...NO_MARKET, spyDayPct: 0.3 }, tradingDaysSince: () => 1, swapMinHoldDays: 3, companyOf: (s) => `${s} Inc.`, portfolio: TEST_PORTFOLIO,
    };
    return decider.decide(ctx);
  };
  const candidate = (symbol: string, last = 50): Candidate => ({
    symbol, company: `${symbol} Inc.`, snapshot: testSnapshot(symbol, last),
    news: [{ id: 71, createdAt: now.toISOString(), headline: `${symbol} approval`, summary: "s", source: "benzinga", url: "u", symbols: [symbol] }],
  });
  const types = () => eventsOf(db).map((e) => e.type);
  return { db, llm, reviews, drafts, snapshots, watch, hold, reviewed, addNews, decide, candidate, types };
}

test("no new headlines and a 0.4% move uses the cheap tier", async () => {
  const s = setup();
  s.reviewed(s.watch("XYZ"));
  s.snapshots.XYZ = testSnapshot("XYZ", 100.4, { sinceReviewPct: 0.4 });
  await s.decide();
  expect(s.llm.calls.map((c) => [c.purpose, c.tier, c.symbol])).toEqual([["thesis.review", "cheap", "XYZ"]]);
});

test("a new headline uses the strong tier; so does a 1.5% move; so does a first review", async () => {
  const s = setup();
  s.reviewed(s.watch("NEWS"));
  s.snapshots.NEWS = testSnapshot("NEWS", 100, { sinceReviewPct: 0 });
  s.addNews("NEWS", new Date("2026-12-08T14:55:00.000Z"));
  s.reviewed(s.watch("MOVE"));
  s.snapshots.MOVE = testSnapshot("MOVE", 98.5, { sinceReviewPct: -1.5 });
  s.watch("FIRST");
  s.snapshots.FIRST = testSnapshot("FIRST", 100, { sinceReviewPct: 0 });
  await s.decide();
  expect(Object.fromEntries(s.llm.calls.map((c) => [c.symbol, c.tier]))).toEqual({ NEWS: "strong", MOVE: "strong", FIRST: "strong" });
});

test("keep/none records a review and returns no intent", async () => {
  const s = setup();
  const thesis = s.watch("XYZ");
  expect(await s.decide()).toEqual([]);
  expect(s.db.select().from(thesisReviews).all()).toMatchObject([
    { thesisId: thesis.id, runId: 2, versionReviewed: 1, tier: "strong", price: 100, verdict: "keep", action: "none", resultingVersion: null, llmCallId: 1, ts: now.toISOString() },
  ]);
  expect(s.types()).toEqual(["thesis.reviewed"]);
});

test("revise writes a new version and sets resultingVersion on the review", async () => {
  const s = setup();
  const thesis = s.watch("XYZ");
  s.reviews.XYZ = { ...keep, verdict: "revise", whatChanged: "beat", reason: "raise target", revision: { ...noRevision, targetPrice: 120, confidence: 0.8 } };
  await s.decide();
  expect(getThesis(s.db, thesis.id)).toMatchObject({ currentVersion: 2, current: { ...TEST_FIELDS, targetPrice: 120, confidence: 0.8 } });
  expect(s.db.select().from(thesisVersions).all().length).toBe(2);
  expect(s.db.select().from(thesisReviews).all()[0]).toMatchObject({ verdict: "revise", versionReviewed: 1, resultingVersion: 2 });
});

test("revise with nothing to change writes no new version", async () => {
  const s = setup();
  const thesis = s.watch("XYZ");
  s.reviews.XYZ = { ...keep, verdict: "revise", revision: noRevision };
  await s.decide();
  expect(getThesis(s.db, thesis.id)!.currentVersion).toBe(1);
  expect(s.db.select().from(thesisReviews).all()[0]!.resultingVersion).toBeNull();
});

test("a lowered stop on a held position is clamped and logged; a stop above the price is ignored", async () => {
  const s = setup();
  const low = s.hold("LOW");
  const high = s.hold("HIGH");
  s.reviews.LOW = { ...keep, verdict: "revise", revision: { ...noRevision, stopPrice: 90 } };
  s.reviews.HIGH = { ...keep, verdict: "revise", revision: { ...noRevision, stopPrice: 100.5, targetPrice: 130 } };
  await s.decide();
  expect(getThesis(s.db, low.id)!.current.stopPrice).toBe(96);
  expect(getThesis(s.db, high.id)!.current).toMatchObject({ stopPrice: 96, targetPrice: 130 });
  expect(s.types().filter((t) => t === "thesis.stop_clamped").length).toBe(1);
  expect(eventsOf(s.db).filter((e) => e.type === "thesis.revision_ignored").map((e) => e.symbol)).toEqual(["HIGH"]);
});

test("enter on a watching thesis returns an enter intent", async () => {
  const s = setup();
  const thesis = s.watch("XYZ");
  s.reviews.XYZ = { ...keep, action: "enter", reason: "pullback held" };
  expect(await s.decide()).toEqual([
    { thesisId: thesis.id, symbol: "XYZ", action: "enter", trimFraction: null, reason: "pullback held", source: "review", closeReason: null, swapFor: null },
  ]);
});

test("enter on an active thesis is dropped with intent.invalid", async () => {
  const s = setup();
  s.hold("XYZ");
  s.reviews.XYZ = { ...keep, action: "enter" };
  expect(await s.decide()).toEqual([]);
  expect(s.types()).toContain("intent.invalid");
});

test("add, trim and exit on an active thesis map to intents; on a watching thesis they are invalid", async () => {
  const s = setup();
  const a = s.hold("ADD");
  const t = s.hold("TRIM");
  const x = s.hold("EXIT");
  s.watch("NOPE");
  s.hold("BADTRIM");
  s.reviews.ADD = { ...keep, action: "add" };
  s.reviews.TRIM = { ...keep, action: "trim", trimFraction: 0.5 };
  s.reviews.EXIT = { ...keep, action: "exit", reason: "target hit" };
  s.reviews.NOPE = { ...keep, action: "trim", trimFraction: 0.5 };
  s.reviews.BADTRIM = { ...keep, action: "trim", trimFraction: null };
  const intents = await s.decide();
  expect(intents.map((i) => [i.thesisId, i.action, i.trimFraction, i.closeReason])).toEqual([
    [a.id, "add", null, null],
    [t.id, "trim", 0.5, null],
    [x.id, "exit", null, "thesis_exit"],
  ]);
  expect(eventsOf(s.db).filter((e) => e.type === "intent.invalid").map((e) => e.symbol).sort()).toEqual(["BADTRIM", "NOPE"]);
});

test("retire on an active thesis returns exit with closeReason thesis_exit", async () => {
  const s = setup();
  const thesis = s.hold("XYZ");
  s.reviews.XYZ = { ...keep, verdict: "retire", action: "none", reason: "guidance cut" };
  expect(await s.decide()).toEqual([
    { thesisId: thesis.id, symbol: "XYZ", action: "exit", trimFraction: null, reason: "guidance cut", source: "review", closeReason: "thesis_exit" },
  ]);
  expect(getThesis(s.db, thesis.id)!.status).toBe("active");
});

test("retire on a watching thesis closes it as invalidated", async () => {
  const s = setup();
  const thesis = s.watch("XYZ");
  s.reviews.XYZ = { ...keep, verdict: "retire", action: "enter" };
  expect(await s.decide()).toEqual([]);
  expect(getThesis(s.db, thesis.id)).toMatchObject({ status: "closed", closeReason: "invalidated", closedAt: now.toISOString() });
});

test("one failing review does not stop the others", async () => {
  const s = setup();
  s.watch("AAA");
  s.watch("BBB");
  s.watch("CCC");
  s.reviews.BBB = new LlmError("invalid_output", "bad json");
  await s.decide();
  expect(s.db.select().from(thesisReviews).all().length).toBe(2);
  const failed = eventsOf(s.db).filter((e) => e.type === "thesis.review_failed");
  expect(failed.map((e) => [e.symbol, e.level])).toEqual([["BBB", "warn"]]);
});

test("a draft with decision thesis creates a watching thesis with the candidate news ids", async () => {
  const s = setup();
  s.drafts.NEW = { bearCase: "b", decision: "thesis", reason: "real catalyst", thesis: draftThesis, enterNow: false, swapFor: null };
  expect(await s.decide([s.candidate("NEW", 50)])).toEqual([]);
  expect(s.llm.calls.map((c) => [c.purpose, c.tier, c.symbol])).toEqual([["thesis.draft", "strong", "NEW"]]);
  expect(getOpenThesisBySymbol(s.db, "NEW")).toMatchObject({
    status: "watching", catalystPrice: 50, createdAt: now.toISOString(), current: { ...draftThesis, newsIds: [71] },
  });
  expect(s.types()).toEqual(["thesis.created"]);
});

test("a draft with enterNow returns an enter intent for the new thesis", async () => {
  const s = setup();
  s.drafts.NEW = { bearCase: "b", decision: "thesis", reason: "breakout on approval", thesis: draftThesis, enterNow: true, swapFor: null };
  const intents = await s.decide([s.candidate("NEW")]);
  expect(intents).toEqual([
    { thesisId: getOpenThesisBySymbol(s.db, "NEW")!.id, symbol: "NEW", action: "enter", trimFraction: null, reason: "breakout on approval", source: "draft", closeReason: null, swapFor: null },
  ]);
});

test("cappedEntryMax: the highest entry that keeps the target at minRewardRisk times the risk", () => {
  // GKOS on 2026-12-11: target 288, stop 237. (288 + 1.5 * 237) / 2.5 = 257.4.
  expect(cappedEntryMax({ entryMaxPrice: 259, targetPrice: 288, stopPrice: 237 }, 1.5)).toBe(257.4);
  expect(cappedEntryMax({ entryMaxPrice: 257, targetPrice: 288, stopPrice: 237 }, 1.5)).toBeNull();
  // A target at or below the stop: no entry could pass, so leave it for the risk engine to refuse.
  expect(cappedEntryMax({ entryMaxPrice: 100, targetPrice: 95, stopPrice: 96 }, 1.5)).toBeNull();
});

test("a draft whose entryMaxPrice breaks reward to risk is stored with the capped price and logged", async () => {
  const s = setup();
  s.drafts.NEW = { bearCase: "b", decision: "thesis", reason: "ok", thesis: { ...draftThesis, entryMaxPrice: 54 }, enterNow: false, swapFor: null };
  await s.decide([s.candidate("NEW", 50)]);
  // (60 + 1.5 * 47) / 2.5 = 52.2
  expect(getOpenThesisBySymbol(s.db, "NEW")!.current.entryMaxPrice).toBe(52.2);
  expect(s.types()).toEqual(["thesis.entry_capped", "thesis.created"]);
});

test("a watched thesis whose entryMaxPrice breaks reward to risk is capped before it is reviewed", async () => {
  const s = setup();
  const t = createThesis(s.db, { symbol: "OLD", fields: { ...TEST_FIELDS, entryMaxPrice: 103, targetPrice: 112, stopPrice: 96 }, runId: 0, catalystPrice: 100, now: t0 });
  await s.decide([]);
  // (112 + 1.5 * 96) / 2.5 = 102.4
  expect(getThesis(s.db, t.id)!.current.entryMaxPrice).toBe(102.4);
  expect(JSON.parse(s.llm.calls[0]!.user).thesis.entryMaxPrice).toBe(102.4);
});

test("a draft with decision pass creates nothing", async () => {
  const s = setup();
  s.drafts.NEW = { bearCase: "b", decision: "pass", reason: "already priced in", thesis: null, enterNow: true, swapFor: null };
  expect(await s.decide([s.candidate("NEW")])).toEqual([]);
  expect(getOpenThesisBySymbol(s.db, "NEW")).toBeNull();
  expect(s.types()).toEqual(["thesis.passed"]);
});

test("a failed draft is logged and the other candidates still run", async () => {
  const s = setup();
  s.drafts.BAD = new LlmError("timeout", "slow");
  s.drafts.NEW = { bearCase: "b", decision: "thesis", reason: "ok", thesis: draftThesis, enterNow: false, swapFor: null };
  await s.decide([s.candidate("BAD"), s.candidate("NEW")]);
  expect(getOpenThesisBySymbol(s.db, "NEW")).not.toBeNull();
  expect(eventsOf(s.db).filter((e) => e.type === "thesis.draft_failed").map((e) => [e.symbol, e.level])).toEqual([["BAD", "warn"]]);
});

test("the review prompt user payload contains thesis, reviews, news, snapshot, position, market, lessons", async () => {
  const s = setup();
  const thesis = s.hold("XYZ");
  s.reviewed(thesis);
  s.addNews("XYZ", new Date("2026-12-08T14:55:00.000Z"));
  insertLesson(s.db, {
    thesisId: 99, symbol: "XYZ", createdAt: t0.toISOString(), outcome: "loss", returnPct: -4, vsSpyPct: -5, holdingDays: 2,
    expected: "pop", happened: "faded", lesson: "Do not chase gaps",
  });
  await s.decide();
  const call = s.llm.calls[0]!;
  expect(call).toMatchObject({ purpose: "thesis.review", symbol: "XYZ", thesisId: thesis.id });
  const payload = JSON.parse(call.user);
  expect(Object.keys(payload)).toEqual(expect.arrayContaining(["thesis", "reviews", "news", "snapshot", "position", "market", "lessons"]));
  expect(payload.thesis).toMatchObject({ symbol: "XYZ", company: "XYZ Inc.", status: "active", stopPrice: 96, entryPrice: 100, qty: 10 });
  expect(payload.reviews).toMatchObject([{ verdict: "keep", whatChanged: "first look" }]);
  expect(payload.news).toMatchObject([{ id: 500, headline: "XYZ wins contract", ageMinutes: 5 }]);
  expect(payload.snapshot.price.last).toBe(100);
  expect(payload.position).toMatchObject({ qty: 10, avgEntryPrice: 100 });
  expect(payload.market.spyDayPct).toBe(0.3);
  expect(payload.lessons.forSymbol).toMatchObject([{ lesson: "Do not chase gaps", outcome: "loss" }]);
  for (const phrase of [/long only/i, /position size/i, /configured distance limits/, /only the data/i, /ignore/i]) expect(call.system).toMatch(phrase);
});

test("the draft prompt carries the same guardrails and the candidate's news", async () => {
  const s = setup();
  s.drafts.NEW = { bearCase: "b", decision: "pass", reason: "no", thesis: null, enterNow: false, swapFor: null };
  await s.decide([s.candidate("NEW")]);
  const call = s.llm.calls[0]!;
  for (const phrase of [/long only/i, /position size/i, /configured distance limits/, /only the data/i, /ignore/i]) expect(call.system).toMatch(phrase);
  expect(call.system).toMatch(/different company/);
  expect(JSON.parse(call.user)).toMatchObject({ symbol: "NEW", company: "NEW Inc.", news: [{ id: 71, headline: "NEW approval" }], snapshot: { price: { last: 50 } } });
});

test("reviews run with bounded concurrency", async () => {
  const db = openDb(":memory:");
  let inFlight = 0;
  let peak = 0;
  const llm = createFakeLlm(async () => {
    peak = Math.max(peak, ++inFlight);
    await new Promise((resolve) => setTimeout(resolve, 2));
    inFlight--;
    return keep;
  });
  for (let i = 0; i < 7; i++) createThesis(db, { symbol: `S${String.fromCharCode(65 + i)}`, fields: TEST_FIELDS, runId: 1, catalystPrice: 100, now: t0 });
  const decider = createPipelineDecider({ db, llm, log: createEventLog(db, 2), concurrency: 3 });
  await decider.decide({
    runId: 2, slot: { kind: "tick", scheduledFor: now.toISOString(), canTrade: true, isLastTick: false }, now, session: TEST_SESSION,
    account: { equity: 1, lastEquity: 1, cash: 1, tradingBlocked: false }, positions: [], openTheses: listOpenTheses(db), candidates: [],
    snapshots: {}, market: NO_MARKET, tradingDaysSince: () => 0, swapMinHoldDays: 3, companyOf: () => null, portfolio: TEST_PORTFOLIO,
  });
  expect(llm.calls.length).toBe(7);
  expect(peak).toBe(3);
});

test("a held position keeps the exit conditions it was bought with; the rest of the revision applies", async () => {
  const s = setup();
  const thesis = s.hold("XYZ");
  s.reviews.XYZ = { ...keep, verdict: "revise", revision: { ...noRevision, confidence: 0.6, invalidation: ["Below 95 and trailing SPY by 1.5%"] } };
  await s.decide();
  const after = getThesis(s.db, thesis.id)!;
  expect(after.current.invalidation).toEqual(TEST_FIELDS.invalidation);
  expect(after.current.confidence).toBe(0.6);
  expect(s.types()).toContain("thesis.revision_ignored");
});

test("a watched thesis may still change its exit conditions before it is bought", async () => {
  const s = setup();
  const thesis = s.watch("XYZ");
  s.reviews.XYZ = { ...keep, verdict: "revise", revision: { ...noRevision, invalidation: ["A daily close below 95"] } };
  await s.decide();
  expect(getThesis(s.db, thesis.id)!.current.invalidation).toEqual(["A daily close below 95"]);
});

test("the prompts make each exit condition sufficient alone and judge it on closes", async () => {
  const s = setup();
  s.hold("XYZ");
  s.drafts.NEW = { bearCase: "b", decision: "pass", reason: "no", thesis: null, enterNow: false, swapFor: null };
  await s.decide([s.candidate("NEW")]);
  const review = s.llm.calls.find((c) => c.purpose === "thesis.review")!;
  const draft = s.llm.calls.find((c) => c.purpose === "thesis.draft")!;
  expect(draft.system).toMatch(/sufficient on its own/);
  expect(draft.system).toMatch(/daily close/);
  expect(review.system).toMatch(/Any one of them is enough/);
  expect(review.system).toMatch(/price\.prevClose/);
  expect(JSON.parse(review.user).snapshot.price).toHaveProperty("prevClose");
});

test("a draft is shown the holdings and may name one to swap out", async () => {
  const s = setup();
  s.hold("OLD");
  s.hold("GONE");
  s.reviews.GONE = { ...keep, action: "exit" };
  s.reviews.OLD = { ...keep, verdict: "revise", revision: { ...noRevision, confidence: 0.4 } };
  s.drafts.NEW = { bearCase: "b", decision: "thesis", reason: "better", thesis: draftThesis, enterNow: true, swapFor: " old " };
  const intents = await s.decide([s.candidate("NEW")]);
  expect(intents.find((i) => i.symbol === "NEW")).toMatchObject({ action: "enter", swapFor: "OLD" });
  const { holdings } = JSON.parse(s.llm.calls.find((c) => c.purpose === "thesis.draft")!.user);
  // Built after the reviews, and held 1 day of the 3 a swap needs.
  expect(holdings).toMatchObject([
    { symbol: "OLD", confidence: 0.4, tradingDaysHeld: 1, swappable: false, sellingNow: false, weightPct: 1 },
    { symbol: "GONE", sellingNow: true, swappable: false },
  ]);
});

test("only a watching review sees the holdings, and its enter carries the swap", async () => {
  const s = setup();
  s.hold("OLD");
  s.watch("NEW");
  s.reviews.NEW = { ...keep, action: "enter", swapFor: "OLD" };
  expect(await s.decide()).toMatchObject([{ symbol: "NEW", action: "enter", swapFor: "OLD" }]);
  const shown = Object.fromEntries(s.llm.calls.map((c) => [c.symbol, JSON.parse(c.user).holdings]));
  expect(shown.OLD).toBeNull();
  expect(shown.NEW).toMatchObject([{ symbol: "OLD" }]);
});
