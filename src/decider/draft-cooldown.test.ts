import { expect, test } from "bun:test";
import { openDb } from "../db";
import { createFakeLlm } from "../llm/fake";
import { LlmError } from "../llm/types";
import { createEventLog } from "../log/events";
import { eventsOf, NO_MARKET, testConfig, TEST_FIELDS, TEST_PORTFOLIO, TEST_SESSION, testSnapshot } from "../testing";
import { createThesis, listOpenTheses, markEntered } from "../thesis/store";
import type { DraftCooldown } from "./draft-cooldown";
import { createPipelineDecider } from "./pipeline-decider";
import type { RunContext } from "./types";

function setup(mode: DraftCooldown = "observe") {
  const db = openDb(":memory:");
  const snap = testSnapshot("NEW");
  snap.volume.relative = 2;
  snap.vsOpeningRangeHighPct = -1;
  const ctx: RunContext = {
    runId: 0, now: new Date(snap.asOf), slot: { scheduledFor: snap.asOf, kind: "tick", isLastTick: false, canTrade: true },
    session: TEST_SESSION, account: { equity: 10000, lastEquity: 10000, cash: 0, tradingBlocked: false }, positions: [],
    snapshots: {}, openTheses: [], market: { ...NO_MARKET, spyVsSma50Pct: 1, spyVsSma200Pct: 2 }, companyOf: () => null, tradingDaysSince: () => 0, swapMinHoldDays: 3,
    portfolio: { ...TEST_PORTFOLIO, openPositions: 8 },
    candidates: [{ symbol: "NEW", company: null, snapshot: snap, news: [] }],
  };
  const answer = { draft: "pass", action: "none" };
  const llm = createFakeLlm((req) => {
    if (req.purpose === "thesis.review") return {
      verdict: "keep", action: answer.action, reason: "", whatChanged: "", confidence: 0.8, trimFraction: null, swapFor: null, revision: null,
    };
    if (answer.draft === "error") throw new LlmError("timeout", "late");
    return { decision: answer.draft, bearCase: "", reason: "", thesis: answer.draft === "pass" ? null : TEST_FIELDS, enterNow: true, swapFor: null };
  });
  const start = Date.parse(snap.asOf);
  async function tick(min: number) {
    ctx.runId++;
    ctx.now = new Date(start + min * 60000);
    snap.asOf = ctx.now.toISOString();
    ctx.openTheses = listOpenTheses(db);
    const log = createEventLog(db, ctx.runId, { now: () => ctx.now });
    return createPipelineDecider({ db, llm, log, cooldown: mode }).decide(ctx);
  }
  const flags = () => eventsOf(db).filter((e) => e.type === "draft.would_skip");
  return { db, llm, ctx, snap, answer, tick, flags };
}

test("observation is the default and never drops a proposal or extends the hour", async () => {
  expect(testConfig({}).draftCooldown).toBe("observe");
  expect(() => testConfig({ DRAFT_COOLDOWN: "yes" })).toThrow();
  const s = setup();
  for (const min of [0, 15, 59, 60]) await s.tick(min);
  expect(s.flags()).toHaveLength(2);
  expect(s.flags()[1]!.data).toMatchObject({ ageMs: 59 * 60000, previousCallId: 1, decision: "pass" });
  s.answer.draft = "thesis";
  expect((await s.tick(75))[0]?.action).toBe("enter");
  expect(s.flags().at(-1)!.data).toMatchObject({ decision: "thesis", enterNow: true, llmCallId: 5 });
});

test("enforcement only skips drafts, and a proposed exit immediately opens drafting", async () => {
  const s = setup("enforce");
  const t = createThesis(s.db, { symbol: "HELD", fields: TEST_FIELDS, runId: 1, catalystPrice: 100, now: s.ctx.now });
  markEntered(s.db, t.id, { qty: 1, price: 100, now: s.ctx.now });
  s.ctx.snapshots.HELD = testSnapshot("HELD");
  await s.tick(0);
  await s.tick(15);
  s.answer.action = "exit";
  await s.tick(30);
  expect(s.llm.calls.map((c) => c.symbol)).toEqual(["HELD", "NEW", "HELD", "HELD", "NEW"]);
  expect(eventsOf(s.db).filter((e) => e.type === "draft.skipped")).toHaveLength(1);
  s.answer.action = "none";
  await s.tick(40);
  s.ctx.snapshots.HELD.price.last = 94;
  await s.tick(50);
  expect(s.llm.calls.at(-1)?.symbol).toBe("NEW");
});

test("changed or missing evidence, open capacity and the last tick invalidate the pass", async () => {
  for (const change of [
    (s: S) => { s.snap.volume.relative = 2.4; },
    (s: S) => { s.snap.volume.relative = null; },
    (s: S) => { s.snap.price.last = 100.5; },
    (s: S) => { s.snap.price.last = 99.5; },
    (s: S) => { s.snap.vsOpeningRangeHighPct = 0.1; },
    (s: S) => { s.snap.vsOpeningRangeHighPct = null; },
    (s: S) => { s.ctx.market.spyVsSma50Pct = null; },
    (s: S) => { s.ctx.market.regime = "risk_off"; },
    (s: S) => { s.ctx.slot.isLastTick = true; },
    (s: S) => { s.ctx.portfolio.openPositions = 7; },
    (s: S) => { s.ctx.candidates[0]!.news.push({ id: 1, createdAt: s.snap.asOf, headline: "New", url: "", source: "", summary: "", symbols: ["NEW"] }); },
  ]) {
    const s = setup("enforce");
    await s.tick(0);
    change(s);
    await s.tick(15);
    expect(s.llm.calls).toHaveLength(2);
  }
});
type S = ReturnType<typeof setup>;

test("a failed observation clears the cached pass, off does no tracking", async () => {
  for (const mode of ["observe", "off"] as const) {
    const s = setup(mode);
    await s.tick(0);
    s.answer.draft = "error";
    await s.tick(15);
    s.answer.draft = "pass";
    await s.tick(30);
    expect(s.flags().map((f) => f.data)).toEqual(mode === "observe" ? [expect.objectContaining({ decision: "error" })] : []);
  }
});
