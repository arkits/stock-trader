import { expect, test } from "bun:test";
import { createFakeAlpaca } from "../alpaca/fake";
import type { NewsClient, NewsItem } from "../alpaca/types";
import { openDb } from "../db";
import { news as newsTable, newsSymbols } from "../db/schema";
import { getSetting } from "../db/settings";
import { createEventLog } from "../log/events";
import { eventsOf } from "../testing";
import { NEWS_MAX_ITEMS_PER_RUN, headlineCounts, ingestNews, newsForSymbolSince } from "./news";

const item = (id: number, createdAt: string, symbols: string[], headline = `h${id}`): NewsItem => ({
  id, createdAt, headline, summary: `s${id}`, source: "benzinga", url: `https://x/${id}`, symbols,
});

function setup(items: NewsItem[] = [], universe = ["AAPL", "MSFT"]) {
  const db = openDb(":memory:");
  const fake = createFakeAlpaca({ news: items });
  const clock = { t: new Date("2026-12-08T15:00:00.000Z") };
  const requests: Array<{ since: string; max: number }> = [];
  const client: NewsClient = {
    getNewsSince: (since, max) => (requests.push({ since, max }), fake.news.getNewsSince(since, max)),
  };
  const deps = {
    db,
    news: client,
    universe: { symbols: async () => new Set(universe) },
    log: createEventLog(db, 1, { now: () => clock.t }),
    now: () => clock.t,
  };
  return { db, fake, clock, requests, deps };
}

test("first run reads from 24h ago and stores the cursor", async () => {
  const s = setup([item(1, "2026-12-08T14:00:00.000Z", ["AAPL"]), item(2, "2026-12-08T14:30:00.000Z", ["MSFT"])]);
  const inserted = await ingestNews(s.deps, 1);
  expect(s.requests).toEqual([{ since: "2026-12-07T15:00:00.000Z", max: NEWS_MAX_ITEMS_PER_RUN }]);
  expect(inserted.map((n) => n.id)).toEqual([1, 2]);
  expect(getSetting(s.db, "news_cursor")).toBe("2026-12-08T14:30:00.000Z");
  expect(s.db.select().from(newsTable).all()[0]).toMatchObject({
    id: 1, createdAt: "2026-12-08T14:00:00.000Z", headline: "h1", summary: "s1", source: "benzinga", url: "https://x/1",
    symbols: ["AAPL"], ingestedAt: "2026-12-08T15:00:00.000Z", runId: 1,
  });
});

test("the next run reads from the stored cursor", async () => {
  const s = setup([item(1, "2026-12-08T14:00:00.000Z", ["AAPL"])]);
  await ingestNews(s.deps, 1);
  s.fake.state.news.push(item(2, "2026-12-08T15:10:00.000Z", ["AAPL"]));
  s.clock.t = new Date("2026-12-08T15:15:00.000Z");
  const inserted = await ingestNews(s.deps, 2);
  expect(s.requests[1]!.since).toBe("2026-12-08T14:00:00.000Z");
  expect(inserted.map((n) => n.id)).toEqual([2]);
  expect(getSetting(s.db, "news_cursor")).toBe("2026-12-08T15:10:00.000Z");
});

test("stores every item, but news_symbols only for universe symbols", async () => {
  const s = setup([item(1, "2026-12-08T14:00:00.000Z", ["AAPL", "KEMPOWR"]), item(2, "2026-12-08T14:01:00.000Z", ["NOKIA"])]);
  const inserted = await ingestNews(s.deps, 1);
  expect(s.db.select().from(newsTable).all().map((n) => n.symbols)).toEqual([["AAPL", "KEMPOWR"], ["NOKIA"]]);
  expect(s.db.select().from(newsSymbols).all()).toEqual([{ newsId: 1, symbol: "AAPL" }]);
  expect(inserted.map((n) => n.symbols)).toEqual([["AAPL"], []]);
});

test("running twice inserts nothing the second time", async () => {
  const s = setup([item(1, "2026-12-08T14:00:00.000Z", ["AAPL"]), item(2, "2026-12-08T14:30:00.000Z", ["AAPL"])]);
  await ingestNews(s.deps, 1);
  expect(await ingestNews(s.deps, 2)).toEqual([]);
  expect(s.db.select().from(newsTable).all().length).toBe(2);
  expect(s.db.select().from(newsSymbols).all().length).toBe(2);
  expect(getSetting(s.db, "news_cursor")).toBe("2026-12-08T14:30:00.000Z");
});

test("a backlog larger than the cap ingests 2000 items and advances the cursor to the last one", async () => {
  const start = new Date("2026-12-08T00:00:00.000Z").getTime();
  const backlog = Array.from({ length: 2300 }, (_, i) => item(i + 1, new Date(start + i * 1000).toISOString(), ["AAPL"]));
  const s = setup(backlog);
  expect((await ingestNews(s.deps, 1)).length).toBe(2000);
  expect(getSetting(s.db, "news_cursor")).toBe(backlog[1999]!.createdAt);
  const rest = await ingestNews(s.deps, 2);
  expect(rest.length).toBe(300);
  expect(s.db.select().from(newsTable).all().length).toBe(2300);
  expect(getSetting(s.db, "news_cursor")).toBe(backlog[2299]!.createdAt);
});

test("emits news.ingested with fetched and inserted counts", async () => {
  const s = setup([item(1, "2026-12-08T14:00:00.000Z", ["AAPL"]), item(2, "2026-12-08T14:30:00.000Z", ["ZZZZ"])]);
  await ingestNews(s.deps, 1);
  await ingestNews(s.deps, 2);
  const emitted = eventsOf(s.db).filter((e) => e.type === "news.ingested");
  expect(emitted.map((e) => e.data)).toEqual([
    { fetched: 2, inserted: 2, withUniverseSymbols: 1, capped: false, cursor: "2026-12-08T14:30:00.000Z" },
    { fetched: 1, inserted: 0, withUniverseSymbols: 0, capped: false, cursor: "2026-12-08T14:30:00.000Z" },
  ]);
});

test("no news leaves the cursor unset and still emits", async () => {
  const s = setup([]);
  expect(await ingestNews(s.deps, 1)).toEqual([]);
  expect(getSetting(s.db, "news_cursor")).toBeNull();
  expect(eventsOf(s.db).map((e) => e.type)).toEqual(["news.ingested"]);
});

test("newsForSymbolSince returns what was learned after the given time, oldest first", async () => {
  const s = setup([item(2, "2026-12-08T14:30:00.000Z", ["AAPL"]), item(1, "2026-12-08T14:00:00.000Z", ["AAPL", "MSFT"])]);
  await ingestNews(s.deps, 1);
  // Published before the first run, but only delivered by the feed after it.
  const late = item(3, "2026-12-08T14:20:00.000Z", ["AAPL"]);
  s.clock.t = new Date("2026-12-08T15:15:00.000Z");
  await ingestNews({ ...s.deps, news: { getNewsSince: async () => [late] } }, 2);

  expect(newsForSymbolSince(s.db, "AAPL", "2026-12-07T00:00:00.000Z").map((n) => n.id)).toEqual([1, 3, 2]);
  expect(newsForSymbolSince(s.db, "AAPL", "2026-12-08T15:00:00.000Z").map((n) => n.id)).toEqual([3]);
  expect(newsForSymbolSince(s.db, "MSFT", "2026-12-07T00:00:00.000Z")).toEqual([
    { id: 1, createdAt: "2026-12-08T14:00:00.000Z", headline: "h1", summary: "s1", source: "benzinga", url: "https://x/1", symbols: ["AAPL", "MSFT"] },
  ]);
  expect(newsForSymbolSince(s.db, "TSLA", "2026-12-07T00:00:00.000Z")).toEqual([]);
});

test("headlineCounts counts publish times inside the 24h and 7d windows", async () => {
  const s = setup([
    item(1, "2026-11-30T12:00:00.000Z", ["AAPL"]), // older than 7 days
    item(2, "2026-12-03T12:00:00.000Z", ["AAPL"]),
    item(3, "2026-12-07T16:00:00.000Z", ["AAPL"]),
    item(4, "2026-12-08T14:00:00.000Z", ["AAPL"]),
    item(5, "2026-12-08T14:00:00.000Z", ["MSFT"]),
  ]);
  await ingestNews({ ...s.deps, news: { getNewsSince: async () => s.fake.state.news } }, 1);
  expect(headlineCounts(s.db, "AAPL", s.clock.t)).toEqual({ last24h: 2, last7d: 3 });
  expect(headlineCounts(s.db, "TSLA", s.clock.t)).toEqual({ last24h: 0, last7d: 0 });
});
