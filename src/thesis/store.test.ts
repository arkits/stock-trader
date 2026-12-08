import { expect, test } from "bun:test";
import { openDb } from "../db";
import { thesisVersions } from "../db/schema";
import {
  closeThesis, closedWithoutLesson, createThesis, getOpenThesisBySymbol, getThesis, insertLesson, lastReviews, lessonsFor,
  listOpenTheses, listTheses, markEntered, recordReview, reviseThesis, setQty,
} from "./store";
import type { ReviewRecord, ThesisFields } from "./types";

const t0 = new Date("2026-12-08T15:00:00.000Z");
const t1 = new Date("2026-12-08T15:15:00.000Z");
const fields: ThesisFields = {
  catalyst: "Raised guidance", newsIds: [11, 12], rationale: "Estimates move up", horizon: "days", reviewBy: "2026-12-15",
  entryMaxPrice: 101, targetPrice: 112, stopPrice: 95, invalidation: ["Guidance walked back"], confidence: 0.7,
};
const make = (db = openDb(":memory:"), symbol = "XYZ") => ({
  db,
  thesis: createThesis(db, { symbol, fields, runId: 1, catalystPrice: 100, now: t0 }),
});
const review = (thesisId: number, over: Partial<ReviewRecord> = {}): ReviewRecord => ({
  thesisId, runId: 1, versionReviewed: 1, tier: "cheap", price: 100, verdict: "keep", action: "none", trimFraction: null,
  whatChanged: "nothing", reason: "intact", confidence: 0.7, resultingVersion: null, llmCallId: 1, ...over,
});

test("createThesis writes version 1 and status watching", () => {
  const { db, thesis } = make();
  expect(thesis).toEqual({
    id: thesis.id, symbol: "XYZ", status: "watching", createdAt: t0.toISOString(), closedAt: null, closeReason: null,
    currentVersion: 1, catalystPrice: 100, entryPrice: null, entryStopPrice: null, enteredAt: null, qty: 0, adds: 0,
    exitPrice: null, current: fields,
  });
  expect(db.select().from(thesisVersions).all()).toMatchObject([{ thesisId: thesis.id, version: 1, runId: 1, createdAt: t0.toISOString() }]);
  expect(getThesis(db, thesis.id)).toEqual(thesis);
  expect(getThesis(db, 999)).toBeNull();
});

test("createThesis throws when the symbol already has an open thesis", () => {
  const { db } = make();
  expect(() => createThesis(db, { symbol: "XYZ", fields, runId: 2, catalystPrice: null, now: t1 })).toThrow();
  expect(listTheses(db).length).toBe(1);
  expect(db.select().from(thesisVersions).all().length).toBe(1);
});

test("reviseThesis writes version 2 and leaves version 1 unchanged", () => {
  const { db, thesis } = make();
  const { thesis: revised, stopClamped } = reviseThesis(db, thesis.id, { targetPrice: 120, confidence: 0.8 }, 2, t1);
  expect(stopClamped).toBe(false);
  expect(revised.currentVersion).toBe(2);
  expect(revised.current).toEqual({ ...fields, targetPrice: 120, confidence: 0.8 });
  const versions = db.select().from(thesisVersions).orderBy(thesisVersions.version).all();
  expect(versions.map((v) => [v.version, v.targetPrice, v.runId, v.createdAt])).toEqual([
    [1, 112, 1, t0.toISOString()],
    [2, 120, 2, t1.toISOString()],
  ]);
});

test("revising an active thesis to a lower stop clamps to entryStopPrice and reports stopClamped", () => {
  const { db, thesis } = make();
  markEntered(db, thesis.id, { price: 100, qty: 10, now: t0 });
  const lowered = reviseThesis(db, thesis.id, { stopPrice: 90 }, 2, t1);
  expect(lowered.thesis.current.stopPrice).toBe(95);
  expect(lowered.stopClamped).toBe(true);
  const raised = reviseThesis(db, thesis.id, { stopPrice: 97 }, 3, t1);
  expect(raised.thesis.current.stopPrice).toBe(97);
  expect(raised.stopClamped).toBe(false);
  // A raised stop may come back down, but never under the stop the position was entered with.
  expect(reviseThesis(db, thesis.id, { stopPrice: 96 }, 4, t1)).toMatchObject({ stopClamped: false, thesis: { current: { stopPrice: 96 } } });
  expect(reviseThesis(db, thesis.id, { stopPrice: 94.99 }, 5, t1)).toMatchObject({ stopClamped: true, thesis: { current: { stopPrice: 95 } } });
});

test("revising a watching thesis may lower the stop", () => {
  const { db, thesis } = make();
  expect(reviseThesis(db, thesis.id, { stopPrice: 90 }, 2, t1)).toMatchObject({ stopClamped: false, thesis: { current: { stopPrice: 90 } } });
});

test("a closed thesis cannot be revised", () => {
  const { db, thesis } = make();
  closeThesis(db, thesis.id, "expired", { exitPrice: null, now: t1 });
  expect(() => reviseThesis(db, thesis.id, { stopPrice: 90 }, 2, t1)).toThrow("closed");
});

test("markEntered sets active, entryPrice, qty, enteredAt, entryStopPrice", () => {
  const { db, thesis } = make();
  expect(markEntered(db, thesis.id, { price: 100.4, qty: 50, now: t1 })).toMatchObject({
    status: "active", entryPrice: 100.4, qty: 50, enteredAt: t1.toISOString(), entryStopPrice: 95, adds: 0,
  });
});

test("setQty with countAdd increments adds", () => {
  const { db, thesis } = make();
  markEntered(db, thesis.id, { price: 100, qty: 50, now: t1 });
  expect(setQty(db, thesis.id, 60, { countAdd: true })).toMatchObject({ qty: 60, adds: 1 });
  expect(setQty(db, thesis.id, 30)).toMatchObject({ qty: 30, adds: 1 });
});

test("closeThesis sets closed, reason, closedAt, exitPrice, qty 0; the symbol can then get a new thesis", () => {
  const { db, thesis } = make();
  markEntered(db, thesis.id, { price: 100, qty: 50, now: t0 });
  expect(closeThesis(db, thesis.id, "stop", { exitPrice: 95, now: t1 })).toMatchObject({
    status: "closed", closeReason: "stop", closedAt: t1.toISOString(), exitPrice: 95, qty: 0, entryPrice: 100,
  });
  expect(getOpenThesisBySymbol(db, "XYZ")).toBeNull();
  const again = createThesis(db, { symbol: "XYZ", fields, runId: 3, catalystPrice: 96, now: t1 });
  expect(getOpenThesisBySymbol(db, "XYZ")!.id).toBe(again.id);
});

test("listing by status", () => {
  const db = openDb(":memory:");
  const a = make(db, "AAA").thesis;
  const b = make(db, "BBB").thesis;
  const c = make(db, "CCC").thesis;
  markEntered(db, b.id, { price: 10, qty: 1, now: t0 });
  closeThesis(db, c.id, "invalidated", { exitPrice: null, now: t1 });
  expect(listOpenTheses(db).map((t) => t.symbol)).toEqual(["AAA", "BBB"]);
  expect(listTheses(db, "watching").map((t) => t.id)).toEqual([a.id]);
  expect(listTheses(db, "closed").map((t) => t.symbol)).toEqual(["CCC"]);
  expect(listTheses(db).length).toBe(3);
});

test("recordReview then lastReviews returns newest first, limited to n", () => {
  const { db, thesis } = make();
  const first = recordReview(db, review(thesis.id, { reason: "one" }), t0);
  recordReview(db, review(thesis.id, { reason: "two", runId: 2, tier: "strong", action: "trim", trimFraction: 0.5 }), t1);
  recordReview(db, review(thesis.id, { reason: "three", runId: 3, verdict: "revise", resultingVersion: 2 }), new Date("2026-12-08T15:30:00.000Z"));
  expect(first).toBeGreaterThan(0);
  const two = lastReviews(db, thesis.id, 2);
  expect(two.map((r) => r.reason)).toEqual(["three", "two"]);
  expect(two[1]).toEqual({ ...review(thesis.id, { reason: "two", runId: 2, tier: "strong", action: "trim", trimFraction: 0.5 }), ts: t1.toISOString() });
  expect(lastReviews(db, thesis.id + 1, 5)).toEqual([]);
});

const lesson = (thesisId: number, symbol: string, n: number) => ({
  thesisId, symbol, createdAt: new Date(t0.getTime() + n * 60_000).toISOString(), outcome: "win" as const, returnPct: n,
  vsSpyPct: 1, holdingDays: 2, expected: "e", happened: "h", lesson: `lesson ${n}`,
});

test("lessonsFor returns every lesson for the symbol and the 10 newest overall", () => {
  const db = openDb(":memory:");
  for (let n = 0; n < 12; n++) insertLesson(db, lesson(n + 1, n < 2 ? "XYZ" : "OTHER", n));
  const { forSymbol, recent } = lessonsFor(db, "XYZ");
  expect(forSymbol.map((l) => l.lesson)).toEqual(["lesson 1", "lesson 0"]);
  expect(recent.length).toBe(10);
  expect(recent[0]!.lesson).toBe("lesson 11");
  expect(recent.at(-1)!.lesson).toBe("lesson 2");
  expect(forSymbol[0]).toEqual({ id: 2, ...lesson(2, "XYZ", 1) });
});

test("closedWithoutLesson excludes theses that already have a lesson", () => {
  const db = openDb(":memory:");
  const a = make(db, "AAA").thesis;
  const b = make(db, "BBB").thesis;
  const old = make(db, "OLD").thesis;
  make(db, "OPEN");
  closeThesis(db, a.id, "expired", { exitPrice: null, now: t1 });
  closeThesis(db, b.id, "stop", { exitPrice: 9, now: t1 });
  closeThesis(db, old.id, "expired", { exitPrice: null, now: new Date("2026-12-01T21:00:00.000Z") });
  insertLesson(db, lesson(b.id, "BBB", 0));
  expect(closedWithoutLesson(db, "2026-12-08T00:00:00.000Z").map((t) => t.symbol)).toEqual(["AAA"]);
});
