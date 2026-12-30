import { expect, test } from "bun:test";
import type { Intent, RunContext } from "../decider/types";
import { openDb } from "../db";
import { createEventLog } from "../log/events";
import { NO_MARKET, TEST_FIELDS, TEST_PORTFOLIO, TEST_SESSION, eventsOf, testSnapshot } from "../testing";
import { mergeIntents, ruleIntents } from "./rules";
import { createThesis, getThesis, listOpenTheses, markEntered } from "./store";

const now = new Date("2026-12-08T20:45:05.000Z");

function setup(isLastTick: boolean, daysOpen = 0) {
  const db = openDb(":memory:");
  const log = createEventLog(db, 1);
  const ctx = (): RunContext => ({
    runId: 1, slot: { kind: "tick", scheduledFor: now.toISOString(), canTrade: true, isLastTick }, now, session: TEST_SESSION,
    account: { equity: 100_000, lastEquity: 100_000, cash: 100_000, tradingBlocked: false }, positions: [],
    openTheses: listOpenTheses(db), candidates: [], snapshots: {}, market: NO_MARKET, tradingDaysSince: () => daysOpen, swapMinHoldDays: 3, companyOf: () => null, portfolio: TEST_PORTFOLIO,
  });
  const add = (symbol: string, horizon: "intraday" | "days", active: boolean) => {
    const t = createThesis(db, { symbol, fields: { ...TEST_FIELDS, horizon }, runId: 1, catalystPrice: 100, now });
    return active ? markEntered(db, t.id, { price: 100, qty: 10, now }) : t;
  };
  return { db, log, ctx, add };
}

test("intraday active thesis on the last tick → exit intent with intraday_close", () => {
  const s = setup(true);
  const day = s.add("DAY", "intraday", true);
  s.add("SWING", "days", true);
  s.add("WATCH", "intraday", false);
  expect(ruleIntents(s.ctx(), s.db, s.log)).toEqual([
    { thesisId: day.id, symbol: "DAY", action: "exit", trimFraction: null, reason: "intraday thesis closed at the last tick of the day", source: "rule", closeReason: "intraday_close" },
  ]);
});

test("an active thesis trading at or below its stop gets an exit as a stop-out", () => {
  const s = setup(false);
  const under = s.add("UNDER", "days", true); // stop 96
  const at = s.add("AT", "days", true);
  s.add("OVER", "days", true);
  s.add("WATCH", "days", false);
  const ctx = {
    ...s.ctx(),
    snapshots: { UNDER: testSnapshot("UNDER", 95.5), OVER: testSnapshot("OVER", 96.01), WATCH: testSnapshot("WATCH", 90) },
    // No snapshot for AT: the price the broker reports for the position is used instead.
    positions: [{ symbol: "AT", qty: 10, avgEntryPrice: 100, marketValue: 960, currentPrice: 96, unrealizedPlPct: -4 }],
  };
  expect(ruleIntents(ctx, s.db, s.log).map((i) => [i.thesisId, i.action, i.source, i.closeReason])).toEqual([
    [under.id, "exit", "rule", "stop"],
    [at.id, "exit", "rule", "stop"],
  ]);
});

test("an intraday position still held from an earlier session is sold at the first run that can", () => {
  const s = setup(false);
  const t = s.add("DAY", "intraday", false);
  markEntered(s.db, t.id, { price: 100, qty: 10, now: new Date("2026-12-07T19:00:00.000Z") }); // yesterday
  expect(ruleIntents(s.ctx(), s.db, s.log).map((i) => [i.symbol, i.action, i.closeReason])).toEqual([["DAY", "exit", "intraday_close"]]);
});

test("intraday thesis on an earlier tick → nothing", () => {
  const s = setup(false);
  s.add("DAY", "intraday", true);
  expect(ruleIntents(s.ctx(), s.db, s.log)).toEqual([]);
});

test("watching thesis after 3 trading days is closed as expired", () => {
  const s = setup(false, 3);
  const watch = s.add("WATCH", "days", false);
  const held = s.add("HELD", "days", true);
  expect(ruleIntents(s.ctx(), s.db, s.log)).toEqual([]);
  expect(getThesis(s.db, watch.id)).toMatchObject({ status: "closed", closeReason: "expired", closedAt: now.toISOString(), exitPrice: null });
  expect(getThesis(s.db, held.id)!.status).toBe("active");
  expect(eventsOf(s.db).filter((e) => e.type === "thesis.expired").map((e) => [e.symbol, e.thesisId])).toEqual([["WATCH", watch.id]]);
});

test("watching thesis after 2 trading days stays open", () => {
  const s = setup(false, 2);
  const watch = s.add("WATCH", "days", false);
  ruleIntents(s.ctx(), s.db, s.log);
  expect(getThesis(s.db, watch.id)!.status).toBe("watching");
});

test("mergeIntents: a rule intent replaces the model intent for the same thesis", () => {
  const intent = (thesisId: number, action: Intent["action"], source: Intent["source"]): Intent => ({
    thesisId, symbol: `S${thesisId}`, action, trimFraction: action === "trim" ? 0.5 : null, reason: "r", source, closeReason: null,
  });
  const merged = mergeIntents([intent(1, "trim", "review"), intent(2, "enter", "draft")], [intent(1, "exit", "rule")]);
  expect(merged.map((i) => [i.thesisId, i.action, i.source])).toEqual([[2, "enter", "draft"], [1, "exit", "rule"]]);
});
