import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./index";
import { QueryError, readonlyQuery } from "./readonly-query";
import { getSetting, setSetting } from "./settings";

const dir = mkdtempSync(join(tmpdir(), "trader-query-"));
const path = join(dir, "trader.db");
const db = openDb(path);
setSetting(db, "a", "1");
setSetting(db, "b", "2");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("returns rows, and says when the limit cut them short", async () => {
  expect(await readonlyQuery(path, "select key, value from settings order by key", 10)).toEqual({
    rows: [{ key: "a", value: "1" }, { key: "b", value: "2" }], truncated: false,
  });
  expect(await readonlyQuery(path, "select key from settings order by key", 1)).toEqual({ rows: [{ key: "a" }], truncated: true });
});

test("nothing can be written", async () => {
  const copy = join(dir, "copy.db");
  for (const sql of [
    "delete from settings", `vacuum into '${copy}'`, `attach '${copy}' as x`, "with x as (select 1) delete from settings",
    "select 1; delete from settings",
  ]) {
    await readonlyQuery(path, sql, 10).catch((err) => expect(err).toBeInstanceOf(QueryError));
  }
  expect(getSetting(db, "a")).toBe("1");
  expect(existsSync(copy)).toBe(false);
  expect(readonlyQuery(path, "with x as (select 1) delete from settings", 10)).rejects.toThrow(/readonly/);
});

test("a bad query is the caller's error", async () => {
  expect(readonlyQuery(path, "select nope from settings", 10)).rejects.toThrow(QueryError);
});

test("a runaway query is killed", async () => {
  const endless = "with recursive n(i) as (select 1 union all select i + 1 from n) select count(*) from n";
  expect(readonlyQuery(path, endless, 10, 500)).rejects.toThrow(/stopped after 500 ms/);
});
