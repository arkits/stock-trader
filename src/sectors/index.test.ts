import { expect, test } from "bun:test";
import { openDb } from "../db";
import { getSetting } from "../db/settings";
import { createEventLog } from "../log/events";
import { eventsOf, fakeSectors } from "../testing";
import { createNasdaqSectorSource, loadSectors, parseNasdaqRows, refreshSectors } from ".";

test("parseNasdaqRows maps class shares to Alpaca symbols and drops preferreds and rows with no sector", () => {
  expect(
    parseNasdaqRows([
      { symbol: "AAPL", sector: "Technology", industry: "Computer Manufacturing" },
      { symbol: "BRK/B", sector: "Finance", industry: "Life Insurance" },
      { symbol: "ABR^D", sector: "Real Estate", industry: "REIT" },
      { symbol: "SPYX", sector: "", industry: "" },
      { symbol: 42 },
    ])
  ).toEqual([
    { symbol: "AAPL", sector: "Technology", industry: "Computer Manufacturing" },
    { symbol: "BRK.B", sector: "Finance", industry: "Life Insurance" },
  ]);
});

test("the Nasdaq source sends a browser-like User-Agent and reads data.rows", async () => {
  let ua = "";
  const fetchFn = (async (_url: string, init: RequestInit) => {
    ua = (init.headers as Record<string, string>)["user-agent"]!;
    return new Response(JSON.stringify({ data: { rows: [{ symbol: "NVDA", sector: "Technology", industry: "Semiconductors" }] } }));
  }) as unknown as typeof fetch;
  expect(await createNasdaqSectorSource(fetchFn).fetchAll()).toEqual([{ symbol: "NVDA", sector: "Technology", industry: "Semiconductors" }]);
  expect(ua).toContain("Mozilla");
  const failing = (async () => new Response("no", { status: 403 })) as unknown as typeof fetch;
  expect(createNasdaqSectorSource(failing).fetchAll()).rejects.toThrow("403");
});

test("refreshSectors fetches once per ET day and keeps the last good copy when a later fetch fails", async () => {
  const db = openDb(":memory:");
  const log = createEventLog(db, 1);
  const source = fakeSectors({ NVDA: "Technology" });
  let now = new Date("2026-12-11T13:00:00.000Z");
  const refresh = () => refreshSectors({ db, source, log, now: () => now });

  await refresh();
  await refresh();
  expect(source.calls).toBe(1);
  expect(loadSectors(db).get("NVDA")).toEqual({ sector: "Technology", industry: "Technology industry" });
  expect(getSetting(db, "sectors_fetched_on")).toBe("2026-12-11");

  now = new Date("2026-12-12T13:00:00.000Z");
  source.fail = true;
  await refresh();
  expect(loadSectors(db).get("NVDA")?.sector).toBe("Technology");
  expect(eventsOf(db).find((e) => e.type === "sectors.refresh_failed")).toMatchObject({ level: "warn" });
  // One try a day: every run would otherwise wait for the same timeout.
  source.fail = false;
  await refresh();
  expect(source.calls).toBe(2);
  expect(getSetting(db, "sectors_fetched_on")).toBe("2026-12-11");

  now = new Date("2026-12-13T13:00:00.000Z");
  await refresh();
  expect(source.calls).toBe(3);
  expect(getSetting(db, "sectors_fetched_on")).toBe("2026-12-13");
});

test("with no copy to fall back on, a failed download is tried again on the next run", async () => {
  const db = openDb(":memory:");
  const source = fakeSectors({ NVDA: "Technology" });
  const refresh = () => refreshSectors({ db, source, log: createEventLog(db, 1), now: () => new Date("2026-12-11T13:00:00.000Z") });
  source.fail = true;
  await refresh();
  source.fail = false;
  await refresh();
  expect(source.calls).toBe(2);
  expect(loadSectors(db).get("NVDA")?.sector).toBe("Technology");
});

test("a file with too few rows is treated as a failure", async () => {
  const db = openDb(":memory:");
  const log = createEventLog(db, 1);
  await refreshSectors({ db, log, now: () => new Date(), source: { fetchAll: async () => [{ symbol: "A", sector: "Technology", industry: "x" }] } });
  expect(loadSectors(db).size).toBe(0);
  expect(eventsOf(db).map((e) => e.type)).toEqual(["sectors.refresh_failed"]);
});
