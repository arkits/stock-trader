import { expect, test } from "bun:test";
import { RISK_DEFAULTS } from "../risk/settings";
import { TEST_FIELDS, testSnapshot } from "../testing";
import { trailingStop } from "./trailing";
import type { Thesis } from "./types";

// Entered at 100 with a stop at 96: one R is $4.
const held: Thesis = {
  id: 1, symbol: "XYZ", status: "active", createdAt: "2026-12-01T15:00:00.000Z", closedAt: null, closeReason: null, currentVersion: 1,
  catalystPrice: 100, entryPrice: 100, entryStopPrice: 96, enteredAt: "2026-12-01T15:00:00.000Z", qty: 10, adds: 0, exitPrice: null,
  current: TEST_FIELDS,
};
const s = { ...RISK_DEFAULTS, trailAtrMultiple: 3, breakevenAtR: 1.5, minStopPct: 0.01 };

function snap(last: number, highSinceEntry: number | null, atrPct: number | null) {
  const base = testSnapshot("XYZ", last, { highSinceEntry });
  return { ...base, trend: { ...base.trend, atrPct } };
}

test("chandelier: the stop rises to the highest close minus three ATRs", () => {
  // ATR 2% of 110 = 2.2; 112 - 6.6 = 105.4.
  expect(trailingStop(held, snap(110, 112, 2), s)).toEqual({ stopPrice: 105.4, rule: "chandelier", detail: expect.any(String) });
});

test("breakeven: past 1.5R the stop moves to the entry when that is higher than the chandelier", () => {
  // 106 is 1.5R above 100. With a wide ATR the chandelier sits lower: 106 - 3 * 4.24 = 93.3.
  expect(trailingStop(held, snap(106, 106, 4), s)).toEqual({ stopPrice: 100, rule: "breakeven", detail: expect.any(String) });
  // Just under 1.5R nothing moves.
  expect(trailingStop(held, snap(105.9, 105.9, 4), s)).toBeNull();
});

test("the stop never moves down", () => {
  // 101 - 3 * 2.02 = 94.9, below the current 96.
  expect(trailingStop(held, snap(101, 101, 2), s)).toBeNull();
  const raised = { ...held, current: { ...held.current, stopPrice: 106 } };
  expect(trailingStop(raised, snap(110, 112, 2), s)).toBeNull();
});

test("the stop stays at least minStopPct under the price", () => {
  // A tiny ATR would put the chandelier at 109.67; the ceiling is 110 * 0.99 = 108.9.
  expect(trailingStop(held, snap(110, 110, 0.1), s)?.stopPrice).toBe(108.9);
});

test("nothing for a watched thesis or missing data", () => {
  expect(trailingStop({ ...held, status: "watching" }, snap(110, 112, 2), s)).toBeNull();
  expect(trailingStop(held, undefined, s)).toBeNull();
  expect(trailingStop(held, snap(103, null, null), s)).toBeNull(); // under 1.5R, no ATR: nothing to go on
});
