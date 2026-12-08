import { expect, test } from "bun:test";
import { atr, pct, rsi, sma } from "./indicators";

test("sma", () => {
  expect(sma([1, 2, 3, 4], 2)).toBe(3.5);
  expect(sma([1], 2)).toBeNull();
});

test("rsi is 100 for strictly rising closes, 0 for strictly falling, null under 15 closes", () => {
  const rising = Array.from({ length: 20 }, (_, i) => 100 + i);
  expect(rsi(rising)).toBe(100);
  expect(rsi([...rising].reverse())).toBe(0);
  expect(rsi(rising.slice(0, 14))).toBeNull();
  expect(rsi(Array.from({ length: 20 }, () => 50))).toBe(50);
});

test("rsi matches Wilder's worked example", () => {
  const closes = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.1, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28];
  expect(rsi(closes)).toBeCloseTo(70.46, 1);
  // One more close: averages are smoothed, not recomputed from scratch.
  expect(rsi([...closes, 46.0])).toBeCloseTo(66.25, 1);
});

test("atr of bars with constant range 2 and no gaps is 2", () => {
  const bars = Array.from({ length: 20 }, (_, i) => ({ t: String(i), o: 100, h: 101, l: 99, c: 100, v: 1 }));
  expect(atr(bars)).toBe(2);
  expect(atr(bars.slice(0, 14))).toBeNull();
});

test("atr uses the gap from the previous close when it is larger than the bar's range", () => {
  const flat = Array.from({ length: 15 }, (_, i) => ({ t: String(i), o: 100, h: 101, l: 99, c: 100, v: 1 }));
  const gapUp = { t: "g", o: 110, h: 111, l: 109, c: 110, v: 1 }; // true range 11
  expect(atr([...flat, gapUp])).toBeCloseTo((2 * 13 + 11) / 14, 10);
});

test("pct", () => {
  expect(pct(100, 102.5)).toBeCloseTo(2.5);
  expect(pct(null, 1)).toBeNull();
  expect(pct(1, null)).toBeNull();
  expect(pct(0, 1)).toBeNull();
});
