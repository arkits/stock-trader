import { expect, test } from "bun:test";
import { livePrice } from "./live-price";

const now = new Date("2026-12-08T15:00:00.000Z");
const ago = (s: number) => new Date(now.getTime() - s * 1000).toISOString();
const trade = (price: number, age: number) => ({ price, at: ago(age) });
const quote = (bid: number, ask: number, age = 1) => ({ bid, ask, at: ago(age) });
const price = (t: ReturnType<typeof trade> | null, q: ReturnType<typeof quote> | null) => livePrice({ trade: t, quote: q }, now, 60).price;

test("a recent trade is the price; a wide quote around it changes nothing", () => {
  expect(price(trade(100, 60), null)).toBe(100);
  expect(price(trade(100, 5), quote(97, 103))).toBe(100);
});

test("the lowest recent sign wins: a narrow quote's middle, or any ask below the trade", () => {
  expect(price(trade(100, 5), quote(99.4, 99.6))).toBe(99.5);
  expect(price(trade(100, 5), quote(95, 99))).toBe(99);
  expect(price(trade(100, 5), quote(100.4, 100.6))).toBe(100);
});

test("an old trade is ignored, and a narrow quote stands in for it", () => {
  expect(price(trade(100, 61), quote(101, 101.2))).toBe(101.1);
  expect(price(null, quote(101, 101.2))).toBe(101.1);
});

test("with nothing recent to go by there is no price, and it says why", () => {
  const live = livePrice({ trade: trade(100, 190), quote: quote(97, 103) }, now, 60);
  expect(live).toMatchObject({ price: null });
  expect(live.stale).toContain("190s old");
  expect(price(trade(100, 61), quote(99.9, 100, 61))).toBeNull();
  expect(price(trade(100, 61), quote(99.9, 0))).toBeNull(); // one-sided
});
