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

test("migration 0002 gives a position bought under the old rules standalone exit conditions, once", async () => {
  const db = openDb(":memory:");
  const add = (id: number, symbol: string, version: number) => {
    db.insert(s.theses).values({ ...thesisRow(symbol, "active"), id, currentVersion: version }).run();
    db.insert(s.thesisVersions).values({
      thesisId: id, version, createdAt: "2026-12-15T15:00:00.000Z", catalyst: "c", newsIds: [7], rationale: "r", horizon: "weeks", reviewBy: "2027-01-08",
      entryMaxPrice: 340, targetPrice: 384, stopPrice: 315, invalidation: ["old"], confidence: 0.65,
    }).run();
  };
  add(14, "NET", 1);
  add(1, "AVGO", 5); // revised since the migration was written
  add(8, "OTHER", 2); // another database's thesis 8
  const text = await Bun.file(new URL("../../drizzle/0002_standalone_exit_conditions.sql", import.meta.url)).text();
  const apply = () => { for (const part of text.split("--> statement-breakpoint")) db.run(sql.raw(part)); };
  apply();
  apply();
  const versions = db.select().from(s.thesisVersions).all();
  expect(versions.map((v) => [v.thesisId, v.version]).sort()).toEqual([[1, 5], [14, 1], [14, 2], [8, 2]]);
  expect(versions.find((v) => v.thesisId === 14 && v.version === 2)).toMatchObject({ stopPrice: 315, targetPrice: 384, newsIds: [7], confidence: 0.65 });
  expect(versions.find((v) => v.thesisId === 14 && v.version === 2)!.invalidation[0]).toContain("$330.03");
  expect(db.select().from(s.theses).all().find((t) => t.id === 14)!.currentVersion).toBe(2);
});
