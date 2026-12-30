import { expect, test } from "bun:test";
import type { Bar } from "../alpaca/types";
import { createFakeLlm } from "../llm/fake";
import { NO_MARKET, TEST_FIELDS, TEST_SESSION, testSnapshot } from "../testing";
import type { Archive, Frame } from "./archive";
import { auditDrafts } from "./audit";
import { history } from "./frame";
import { replayLedger } from "./ledger";
import { replay } from "./run";

const at = "2026-12-08T15:00:00.000Z";
const decisionAt = "2026-12-08T15:00:20.000Z";
const iso = (minutes: number) => new Date(Date.parse(at) + minutes * 60000).toISOString();
const bar = (minutes: number, price: number, low = price): Bar => ({
  t: iso(minutes), c: price, o: price, l: low, h: price, v: 100,
});
const answer = { decision: "thesis", bearCase: "", reason: "guidance", thesis: TEST_FIELDS, enterNow: true };

function fixture(): Archive {
  const snapshot = testSnapshot("ABC");
  const frame: Frame = {
    at, decisionAt, id: 1, enabled: true, session: TEST_SESSION, risk: { maxPositionPct: 0.1 },
    slot: { scheduledFor: at, isLastTick: false, canTrade: true, kind: "tick" },
    calls: [{ symbol: "ABC", purpose: "thesis.draft", input: { now: at, snapshot, market: NO_MARKET, news: [] }, answer }],
  };
  return {
    version: 1, cash: 10000, sectors: {}, frames: [frame],
    minutes: { ABC: [bar(-1, 100), bar(0, 100, 80), bar(1, 100), bar(2, 105)] },
    daily: { ABC: [bar(0, 105, 80)] },
  };
}

test("the run uses actual limit sizing, ignores the pre-submission low and never mutates the archive", async () => {
  const archive = fixture();
  const before = JSON.stringify(archive);
  const result = await replay(archive, { mode: "recorded" });
  expect(result).toMatchObject({ grossPnl: 45, open: 1, fills: 1, modelCalls: 0, decisions: 1 });
  expect(await replay(archive, { mode: "recorded" })).toEqual(result);
  expect(JSON.stringify(archive)).toBe(before);
  expect((await replay(archive, { mode: "recorded", risk: { maxPositionPct: 0.05 } })).grossPnl).toBe(20);
  expect((await replay(archive, { mode: "recorded", fill: "partial" })).grossPnl).toBe(25);
  expect((await replay(archive, { mode: "recorded", feeBps: 10 })).netPnl).toBe(44.1);
});

test("a gap through a stop fills at the worse open and reports slippage", async () => {
  const archive = fixture();
  archive.minutes.ABC![3] = bar(2, 90);
  expect(await replay(archive, { mode: "recorded" })).toMatchObject({ fills: 2, open: 0, grossPnl: -90, stopSlippageUsd: 54 });
});

test("a limit touched only inside a bar is ambiguous, conservative by default", async () => {
  const archive = fixture();
  archive.minutes.ABC![2] = bar(1, 103, 99);
  expect(await replay(archive, { mode: "recorded" })).toMatchObject({ ambiguous: 1, fills: 0 });
  expect(await replay(archive, { mode: "recorded", fill: "touch" })).toMatchObject({ ambiguous: 1, fills: 1 });
});

test("fresh prompts cannot see archived decisions, future bars or future snapshots", async () => {
  const archive = fixture();
  const fake = createFakeLlm(() => ({ ...answer, swapFor: null, decision: "pass", thesis: null }));
  const frame = archive.frames[0]!;
  expect(history(archive, frame, "ABC", Date.parse(at)).daily).toEqual([bar(-1, 100)]);
  expect(await replay(archive, { mode: "fresh", maxCalls: 1, model: () => fake })).toMatchObject({ modelCalls: 1, fills: 0 });
  expect(fake.calls[0]!.user).not.toContain(TEST_FIELDS.catalyst);
  frame.calls[0]!.input.snapshot!.asOf = iso(1);
  await expect(replay(archive, { mode: "fresh", maxCalls: 1, model: () => fake })).rejects.toThrow("Future snapshot");
  expect(fake.calls).toHaveLength(1);
});

test("a fresh budget cannot be overrun by parallel drafts, and zero is refused", async () => {
  const archive = fixture();
  const frame = archive.frames[0]!;
  frame.calls.push({ ...frame.calls[0]!, symbol: "DEF" });
  const model = createFakeLlm(() => answer);
  for (const maxCalls of [0, 1]) {
    await expect(replay(archive, { mode: "fresh", maxCalls, model: () => model })).rejects.toThrow();
  }
  expect(model.calls).toHaveLength(0);
});

test("recorded reviews of incompatible holdings cannot cause a sell", async () => {
  const archive = fixture();
  const frame = archive.frames[0]!;
  archive.frames.push({
    ...frame, id: 2, at: iso(2), decisionAt: iso(2), calls: [{
      symbol: "ABC", purpose: "thesis.review",
      input: { ...frame.calls[0]!.input, now: iso(2), thesis: {
        company: null, createdAt: at, catalyst: TEST_FIELDS.catalyst, status: "active", qty: 8, addsUsed: 0,
      } },
      answer: { verdict: "retire", action: "exit", whatChanged: "", confidence: 1, reason: "", trimFraction: null, revision: null },
    }],
  });
  expect(await replay(archive, { mode: "recorded" })).toMatchObject({ divergences: { differentPosition: 1 }, open: 1 });
  archive.frames[1]!.calls[0]!.input.thesis!.qty = 9;
  expect(await replay(archive, { mode: "recorded" })).toMatchObject({ divergences: {}, open: 0, fills: 2 });
});

test("momentum control, analyst exclusion, invalid risk input and closed gates", async () => {
  const archive = fixture();
  const f = archive.frames[0]!;
  const input = f.calls[0]!.input;
  input.snapshot!.volume.relative = 2;
  input.snapshot!.vsOpeningRangeHighPct = 1;
  input.snapshot!.relToSpyDayPct = 2;
  input.news = [{ id: 1, createdAt: at, source: "wire", headline: "Broker upgrades ABC", summary: "" }];
  expect(await replay(archive, { mode: "momentum" })).toMatchObject({ fills: 1, modelCalls: 0 });
  expect(await replay(archive, { mode: "recorded", excludeAnalyst: true })).toMatchObject({ excluded: 1, fills: 0 });
  await expect(replay(archive, { mode: "recorded", risk: { maxPositionPct: 5 } })).rejects.toThrow();
  f.enabled = false;
  expect((await replay(archive, { mode: "recorded" })).fills).toBe(0);
});

test("ledger checks cash, partial exits, next-minute matched SPY, closing mark, fees and reported difference", () => {
  const archive = fixture();
  archive.benchmark = [bar(0, 1), bar(1, 100), bar(2, 110)];
  archive.daily.SPY = [bar(0, 120)];
  archive.ledger = { fees: 0.1, endEquity: 10006.9, fills: [
    { at, symbol: "ABC", qty: 2, price: 100, side: "buy" },
    { at: iso(1), symbol: "ABC", qty: 1, price: 102, side: "sell" },
  ] };
  expect(replayLedger(archive)).toMatchObject({ difference: 0, grossPnl: 7, netPnl: 6.9, matchedSpyPnl: 30 });
  archive.ledger.fills[1]!.qty = 3;
  expect(() => replayLedger(archive)).toThrow("Invalid ledger");
});

test("historical audit uses the original portfolio and counts a missed proposal and its actual cost", () => {
  const archive = fixture();
  const frame = archive.frames[0]!;
  frame.capacity = { openPositions: 8, maxOpenPositions: 8, saleProposed: false };
  const call = frame.calls[0]!;
  call.answer = { ...answer, thesis: null, decision: "pass" };
  call.input.market = { ...NO_MARKET, spyVsSma50Pct: 1, spyVsSma200Pct: 2 };
  call.input.snapshot!.volume.relative = 1;
  call.input.snapshot!.vsOpeningRangeHighPct = 1;
  const next = structuredClone(frame);
  next.id++;
  next.at = next.decisionAt = next.calls[0]!.input.now = next.calls[0]!.input.snapshot!.asOf = iso(15);
  next.calls[0]!.answer = answer;
  next.calls[0]!.costUsd = 0.05;
  archive.frames.push(next);
  expect(auditDrafts(archive)).toMatchObject({ drafts: 2, flagged: 1, proposedEntries: 1, estimatedCostUsd: 0.05 });
  next.capacity!.saleProposed = true;
  expect(auditDrafts(archive).flagged).toBe(0);
});
