import { expect, test } from "bun:test";
import { buildDaySchedule, dueSlot } from "./schedule";

const normal = { date: "2026-12-08", open: "2026-12-08T14:30:00.000Z", close: "2026-12-08T21:00:00.000Z" };
const early = { date: "2026-11-27", open: "2026-11-27T14:30:00.000Z", close: "2026-11-27T18:00:00.000Z" };

test("normal day", () => {
  const s = buildDaySchedule(normal, 15);
  expect(s[0]).toEqual({ kind: "premarket", scheduledFor: "2026-12-08T14:00:00.000Z", canTrade: false, isLastTick: false });
  const ticks = s.filter((x) => x.kind === "tick");
  expect(ticks.length).toBe(25);
  expect(ticks[0]!.scheduledFor).toBe("2026-12-08T14:45:00.000Z");
  expect(ticks.every((t) => t.canTrade)).toBe(true);
  expect(ticks.filter((t) => t.isLastTick).length).toBe(1);
  expect(ticks.at(-1)).toMatchObject({ scheduledFor: "2026-12-08T20:45:00.000Z", isLastTick: true });
  expect(s.at(-1)).toEqual({ kind: "postclose", scheduledFor: "2026-12-08T21:10:00.000Z", canTrade: false, isLastTick: false });
});

test("early close at 18:00Z has 13 ticks ending 17:45Z", () => {
  const s = buildDaySchedule(early, 15);
  const ticks = s.filter((x) => x.kind === "tick");
  expect(ticks.length).toBe(13);
  expect(ticks.at(-1)).toMatchObject({ scheduledFor: "2026-11-27T17:45:00.000Z", isLastTick: true });
  expect(s.at(-1)).toMatchObject({ kind: "postclose", scheduledFor: "2026-11-27T18:10:00.000Z" });
});

test("a 30 minute interval halves the ticks and still ends at or before close minus 15", () => {
  const ticks = buildDaySchedule(normal, 30).filter((x) => x.kind === "tick");
  expect(ticks.map((t) => t.scheduledFor).slice(0, 2)).toEqual(["2026-12-08T14:45:00.000Z", "2026-12-08T15:15:00.000Z"]);
  expect(ticks.at(-1)).toMatchObject({ scheduledFor: "2026-12-08T20:45:00.000Z", isLastTick: true });
});

test("an offset moves every tick and keeps the last one at or before close minus 15", () => {
  const ticks = buildDaySchedule(normal, 15, 6).filter((x) => x.kind === "tick");
  expect(ticks[0]!.scheduledFor).toBe("2026-12-08T14:51:00.000Z");
  expect(ticks[1]!.scheduledFor).toBe("2026-12-08T15:06:00.000Z");
  expect(ticks.at(-1)).toMatchObject({ scheduledFor: "2026-12-08T20:36:00.000Z", isLastTick: true });
  expect(ticks.length).toBe(24);
});

test("dueSlot: inside the grace window returns the slot, outside returns null", () => {
  const s = buildDaySchedule(normal, 15);
  expect(dueSlot(s, new Date("2026-12-08T15:00:20.000Z"))).toMatchObject({ kind: "tick", scheduledFor: "2026-12-08T15:00:00.000Z" });
  expect(dueSlot(s, new Date("2026-12-08T15:07:00.000Z"))).toBeNull();
  expect(dueSlot(s, new Date("2026-12-08T13:59:59.000Z"))).toBeNull();
  expect(dueSlot(s, new Date("2026-12-08T14:00:00.000Z"))).toMatchObject({ kind: "premarket" });
  expect(dueSlot(s, new Date("2026-12-08T15:07:00.000Z"), 10)).toMatchObject({ scheduledFor: "2026-12-08T15:00:00.000Z" });
});
