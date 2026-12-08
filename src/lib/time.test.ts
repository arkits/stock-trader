import { expect, test } from "bun:test";
import { etDate, etWallTimeToUtc, tradingDaysBetween } from "./time";

test("etDate uses the New York calendar day", () => {
  expect(etDate(new Date("2026-12-08T03:00:00Z"))).toBe("2026-12-07");
  expect(etDate(new Date("2026-12-08T15:00:00Z"))).toBe("2026-12-08");
});

test("wall time before and after the March 8 2026 DST change", () => {
  expect(etWallTimeToUtc("2026-03-06", "16:00").toISOString()).toBe("2026-03-06T21:00:00.000Z");
  expect(etWallTimeToUtc("2026-03-09", "16:00").toISOString()).toBe("2026-03-09T20:00:00.000Z");
  expect(etWallTimeToUtc("2026-12-08", "09:30").toISOString()).toBe("2026-12-08T14:30:00.000Z");
});

const day = (date: string) => ({ date, open: `${date}T14:30:00.000Z`, close: `${date}T21:00:00.000Z` });

test("tradingDaysBetween counts sessions that opened after from and at or before to", () => {
  const cal = [day("2026-12-04"), day("2026-12-07"), day("2026-12-08")];
  expect(tradingDaysBetween(cal, "2026-12-04T15:00:00.000Z", "2026-12-08T15:00:00.000Z")).toBe(2);
  expect(tradingDaysBetween(cal, "2026-12-08T15:00:00.000Z", "2026-12-08T20:00:00.000Z")).toBe(0);
  expect(tradingDaysBetween(cal, "2026-12-03T00:00:00.000Z", "2026-12-08T14:30:00.000Z")).toBe(3);
});

import { isRegularHours } from "./time";

test("isRegularHours is 09:30 to 16:00 New York on weekdays", () => {
  expect(isRegularHours(new Date("2026-12-08T14:30:00Z"))).toBe(true);
  expect(isRegularHours(new Date("2026-12-08T20:59:59Z"))).toBe(true);
  expect(isRegularHours(new Date("2026-12-08T14:29:59Z"))).toBe(false);
  expect(isRegularHours(new Date("2026-12-08T21:00:00Z"))).toBe(false);
  expect(isRegularHours(new Date("2026-07-08T13:30:00Z"))).toBe(true); // summer time
  expect(isRegularHours(new Date("2026-12-05T15:00:00Z"))).toBe(false); // Saturday
});
