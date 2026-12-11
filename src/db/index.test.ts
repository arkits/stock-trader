import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { openDb } from "./index";
import * as s from "./schema";
import { getSetting, setSetting } from "./settings";

const TABLES = [
  "equity_snapshots", "events", "lessons", "llm_calls", "news", "news_symbols", "orders", "runs", "settings", "symbol_sectors",
  "theses", "thesis_reviews", "thesis_versions",
];

test("migrations create every table", () => {
  const db = openDb(":memory:");
  const rows = db.all<{ name: string }>(
    sql`select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name != '__drizzle_migrations' order by name`
  );
  expect(rows.map((r) => r.name)).toEqual(TABLES);
});

const thesisRow = (symbol: string, status: "watching" | "active" | "closed") => ({
  symbol, status, direction: "long" as const, createdAt: "2026-12-08T15:00:00.000Z", currentVersion: 1, qty: 0, adds: 0,
});

test("one open thesis per symbol", () => {
  const db = openDb(":memory:");
  db.insert(s.theses).values(thesisRow("NVDA", "closed")).run();
  db.insert(s.theses).values(thesisRow("NVDA", "watching")).run();
  expect(() => db.insert(s.theses).values(thesisRow("NVDA", "active")).run()).toThrow();
  db.insert(s.theses).values(thesisRow("AMD", "active")).run();
});

test("runs are unique per kind and slot", () => {
  const db = openDb(":memory:");
  const row = { kind: "tick" as const, scheduledFor: "2026-12-08T15:00:00.000Z", status: "running" as const, canTrade: true };
  db.insert(s.runs).values(row).run();
  expect(() => db.insert(s.runs).values(row).run()).toThrow();
  db.insert(s.runs).values({ ...row, kind: "manual" }).run();
});

test("settings round-trip and overwrite", () => {
  const db = openDb(":memory:");
  setSetting(db, "a", "1");
  expect(getSetting(db, "a")).toBe("1");
  setSetting(db, "a", "2");
  expect(getSetting(db, "a")).toBe("2");
  expect(getSetting(db, "b")).toBeNull();
});
