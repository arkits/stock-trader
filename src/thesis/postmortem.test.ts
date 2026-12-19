import { expect, test } from "bun:test";
import { openDb } from "../db";
import { equitySnapshots, lessons, orders } from "../db/schema";
import { createFakeLlm } from "../llm/fake";
import { LlmError } from "../llm/types";
import { createEventLog } from "../log/events";
import { TEST_FIELDS, eventsOf } from "../testing";
import { measure, writePostmortems } from "./postmortem";
import { closeThesis, createThesis, insertLesson, markEntered, recordReview } from "./store";
import type { CloseReason } from "./types";

const opened = new Date("2026-12-07T15:00:00.000Z");
const closed = new Date("2026-12-08T15:00:00.000Z");
const now = new Date("2026-12-08T21:10:00.000Z");
const since = "2026-12-01T00:00:00.000Z";
const answer = { expected: "A re-rating on raised guidance", happened: "It ran to the target in a day", lesson: "Guidance raises with volume follow through." };

function setup(reply: unknown = answer) {
  const db = openDb(":memory:");
  const llm = createFakeLlm(() => {
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const deps = { db, llm, log: createEventLog(db, 9, { now: () => now }), now: () => now };
  const spy = (ts: Date, spyPrice: number) =>
    db.insert(equitySnapshots).values({ runId: 1, ts: ts.toISOString(), equity: 100_000, cash: 100_000, invested: 0, spyPrice }).run();
  const trade = (symbol: string, entry: number | null, exit: number | null, reason: CloseReason = "thesis_exit") => {
    const thesis = createThesis(db, { symbol, fields: TEST_FIELDS, runId: 1, catalystPrice: 100, now: opened });
    if (entry !== null) markEntered(db, thesis.id, { price: entry, qty: 10, now: opened });
    return closeThesis(db, thesis.id, reason, { exitPrice: exit, now: closed });
  };
  const run = () => writePostmortems(deps, 9, since);
  const stored = () => db.select().from(lessons).orderBy(lessons.id).all();
  return { db, llm, spy, trade, run, stored };
}

test("a thesis entered at 100 and closed at 104 gets outcome win, returnPct 4", async () => {
  const s = setup();
  const thesis = s.trade("XYZ", 100, 104);
  expect(await s.run()).toBe(1);
  expect(s.stored()).toEqual([
    {
      id: 1, thesisId: thesis.id, symbol: "XYZ", createdAt: now.toISOString(), outcome: "win", returnPct: 4, vsSpyPct: null, holdingDays: 1,
      ...answer,
    },
  ]);
  expect(s.llm.calls.map((c) => [c.purpose, c.tier, c.symbol, c.thesisId])).toEqual([["postmortem", "strong", "XYZ", thesis.id]]);
  expect(eventsOf(s.db).map((e) => [e.type, e.symbol])).toEqual([["thesis.postmortem", "XYZ"]]);
});

test("SPY +1% over the holding period → vsSpyPct 3", async () => {
  const s = setup();
  s.spy(new Date("2026-12-07T14:45:00.000Z"), 590); // further from the entry than the next one
  s.spy(new Date("2026-12-07T15:01:00.000Z"), 600);
  s.spy(new Date("2026-12-08T14:59:00.000Z"), 606);
  s.spy(new Date("2026-12-08T20:45:00.000Z"), 630);
  s.trade("XYZ", 100, 104);
  await s.run();
  expect(s.stored()[0]!.returnPct).toBeCloseTo(4);
  expect(s.stored()[0]!.vsSpyPct).toBeCloseTo(3);
});

test("a SPY snapshot hours away from the entry or the exit is not used", async () => {
  const s = setup();
  s.spy(new Date("2026-12-05T15:00:00.000Z"), 600);
  s.spy(new Date("2026-12-08T14:59:00.000Z"), 606);
  s.trade("XYZ", 100, 104);
  await s.run();
  expect(s.stored()[0]).toMatchObject({ returnPct: 4, vsSpyPct: null });
});

test("never-entered thesis → outcome not_entered, returnPct null", async () => {
  const s = setup();
  s.trade("XYZ", null, null, "expired");
  await s.run();
  expect(s.stored()[0]).toMatchObject({ outcome: "not_entered", returnPct: null, vsSpyPct: null, holdingDays: null });
});

test("+0.3% → flat; −0.6% → loss", async () => {
  const s = setup();
  s.trade("FLAT", 100, 100.3);
  s.trade("LOSS", 100, 99.4, "stop");
  s.trade("GONE", 100, null, "manual");
  await s.run();
  expect(s.stored().map((l) => [l.symbol, l.outcome])).toEqual([["FLAT", "flat"], ["LOSS", "loss"], ["GONE", "unknown"]]);
  expect(s.stored()[2]!.returnPct).toBeNull();
});

test("a thesis that already has a lesson is skipped, and so is one closed before the window", async () => {
  const s = setup();
  const done = s.trade("DONE", 100, 104);
  insertLesson(s.db, {
    thesisId: done.id, symbol: "DONE", createdAt: now.toISOString(), outcome: "win", returnPct: 4, vsSpyPct: null, holdingDays: 1,
    expected: "e", happened: "h", lesson: "l",
  });
  const old = createThesis(s.db, { symbol: "OLD", fields: TEST_FIELDS, runId: 1, catalystPrice: 100, now: opened });
  closeThesis(s.db, old.id, "expired", { exitPrice: null, now: new Date("2026-11-20T21:00:00.000Z") });
  expect(await s.run()).toBe(0);
  expect(s.llm.calls).toEqual([]);
});

test("a failed call writes no lesson and logs postmortem.failed; the next run picks the thesis up again", async () => {
  const s = setup(new LlmError("rate_limit", "429"));
  s.trade("XYZ", 100, 104);
  expect(await s.run()).toBe(0);
  expect(s.stored()).toEqual([]);
  expect(eventsOf(s.db).map((e) => [e.type, e.level, e.symbol])).toEqual([["postmortem.failed", "warn", "XYZ"]]);
  expect(await s.run()).toBe(0);
  expect(s.llm.calls.length).toBe(2);
});

test("the prompt carries the thesis, its reviews and the measured result", async () => {
  const s = setup();
  const thesis = s.trade("XYZ", 100, 104);
  recordReview(s.db, {
    thesisId: thesis.id, runId: 2, versionReviewed: 1, tier: "strong", price: 103, verdict: "keep", action: "exit", trimFraction: null,
    whatChanged: "hit target", reason: "take it", confidence: 0.7, resultingVersion: null, llmCallId: 1,
  }, closed);
  await s.run();
  const payload = JSON.parse(s.llm.calls[0]!.user);
  expect(payload.thesis).toMatchObject({ symbol: "XYZ", closeReason: "thesis_exit", entryPrice: 100, exitPrice: 104, catalyst: "Raised guidance" });
  expect(payload.result).toMatchObject({ outcome: "win", returnPct: 4, holdingDays: 1 });
  expect(payload.reviews).toMatchObject([{ action: "exit", reason: "take it" }]);
  expect(s.llm.calls[0]!.system).toMatch(/lesson/i);
});

test("trims and adds contribute to gross returns even when the final sale is a loss", async () => {
  const s = setup();
  const t = s.trade("XYZ", 100, 98);
  const fills = [
    { role: "entry", side: "buy", qty: 10, price: 100 },
    { role: "trim", side: "sell", qty: 7, price: 130 },
    { role: "add", side: "buy", qty: 2, price: 110 },
    { role: "exit", side: "sell", qty: 5, price: 98 },
  ] as const;
  for (const f of fills) {
    s.db.insert(orders).values({
      clientOrderId: f.role, symbol: t.symbol, thesisId: t.id, runId: 1, role: f.role, side: f.side, type: "market",
      qty: f.qty, filledQty: f.qty, filledAvgPrice: f.price, status: "filled", submittedAt: opened.toISOString(),
    }).run();
  }
  await s.run();
  expect(s.stored()[0]).toMatchObject({ outcome: "win", returnPct: 14.7541 });
  expect(JSON.parse(s.llm.calls[0]!.user).fills).toHaveLength(4);
  s.db.$client.run("update orders set filled_qty=4 where role='exit'");
  expect(measure(s.db, t).outcome).toBe("unknown");
});
