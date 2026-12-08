import { expect, test } from "bun:test";
import { openDb } from "../db";
import { events } from "../db/schema";
import { eventsOf } from "../testing";
import { createEventLog } from "./events";

test("emit writes a row and a JSON line, seq increments", () => {
  const db = openDb(":memory:");
  const lines: string[] = [];
  const log = createEventLog(db, 7, { now: () => new Date("2026-12-08T15:00:00Z"), out: (l) => lines.push(l) });
  log.emit({ type: "news.ingested", message: "x", data: { n: 2 } });
  log.emit({ type: "error", level: "error", message: "y", symbol: "NVDA", thesisId: 3 });

  const rows = db.select().from(events).orderBy(events.seq).all();
  expect(rows.length).toBe(2);
  expect(rows[0]).toMatchObject({
    runId: 7, seq: 0, type: "news.ingested", level: "info", message: "x", ts: "2026-12-08T15:00:00.000Z",
    symbol: null, thesisId: null, data: { n: 2 },
  });
  expect(rows[1]).toMatchObject({ seq: 1, level: "error", symbol: "NVDA", thesisId: 3, data: null });
  expect(lines.length).toBe(2);
  expect(JSON.parse(lines[0]!)).toMatchObject({ type: "news.ingested", runId: 7, message: "x", data: { n: 2 } });
});

test("a log without a run stores a null runId", () => {
  const db = openDb(":memory:");
  createEventLog(db, null, { out: () => {} }).emit({ type: "settings.changed", message: "z" });
  expect(db.select().from(events).all()[0]!.runId).toBeNull();
});

test("a second log for the same run carries on the run's sequence", () => {
  const db = openDb(":memory:");
  const first = createEventLog(db, 4, { out: () => {} });
  first.emit({ type: "a", message: "a" });
  first.emit({ type: "b", message: "b" });
  createEventLog(db, 4, { out: () => {} }).emit({ type: "c", message: "c" });
  createEventLog(db, 5, { out: () => {} }).emit({ type: "d", message: "d" });
  expect(eventsOf(db).map((e) => [e.runId, e.seq])).toEqual([[4, 0], [4, 1], [4, 2], [5, 0]]);
});
