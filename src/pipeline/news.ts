import { and, asc, eq, gt, gte, sql } from "drizzle-orm";
import type { NewsClient, NewsItem } from "../alpaca/types";
import type { Db } from "../db";
import { news, newsSymbols } from "../db/schema";
import { getSetting, setSetting } from "../db/settings";
import type { EventLog, Now } from "../log/events";
import type { Universe } from "./universe";

export const NEWS_MAX_ITEMS_PER_RUN = 2000;
const CURSOR_KEY = "news_cursor";
const DAY_MS = 86_400_000;

/**
 * Pulls market-wide news since the stored cursor and stores each item once.
 * Returns the items that were new, with their symbols narrowed to the tradable universe.
 * A backlog bigger than the cap is worked off over the following runs: the cursor only moves to the last item read.
 */
export async function ingestNews(
  deps: { db: Db; news: NewsClient; universe: Pick<Universe, "symbols">; log: EventLog; now: Now },
  runId: number
): Promise<NewsItem[]> {
  const { db } = deps;
  const nowIso = deps.now().toISOString();
  const since = getSetting(db, CURSOR_KEY) ?? new Date(deps.now().getTime() - DAY_MS).toISOString();

  const fetched = await deps.news.getNewsSince(since, NEWS_MAX_ITEMS_PER_RUN);
  const universe = await deps.universe.symbols();

  const inserted: NewsItem[] = [];
  let cursor = since;
  // bun:sqlite has one connection, so the cursor write below is part of this transaction too.
  db.transaction((tx) => {
    for (const item of fetched) {
      if (item.createdAt > cursor) cursor = item.createdAt;
      const row = tx
        .insert(news)
        .values({ ...item, ingestedAt: nowIso, runId })
        .onConflictDoNothing()
        .returning({ id: news.id })
        .get();
      if (!row) continue; // already stored: the cursor is inclusive, so the newest item comes back every run
      const symbols = [...new Set(item.symbols.filter((s) => universe.has(s)))];
      if (symbols.length) {
        tx.insert(newsSymbols).values(symbols.map((symbol) => ({ newsId: item.id, symbol }))).run();
      }
      inserted.push({ ...item, symbols });
    }
    if (fetched.length) setSetting(db, CURSOR_KEY, cursor);
  });

  const capped = fetched.length >= NEWS_MAX_ITEMS_PER_RUN;
  deps.log.emit({
    type: "news.ingested",
    level: capped ? "warn" : "info",
    message: `${inserted.length} new of ${fetched.length} fetched${capped ? " (cap reached, backlog continues next run)" : ""}`,
    data: {
      fetched: fetched.length,
      inserted: inserted.length,
      withUniverseSymbols: inserted.filter((n) => n.symbols.length > 0).length,
      capped,
      cursor: fetched.length ? cursor : null,
    },
  });
  return inserted;
}

const toItem = (row: typeof news.$inferSelect): NewsItem => ({
  id: row.id,
  createdAt: row.createdAt,
  headline: row.headline,
  summary: row.summary,
  source: row.source,
  url: row.url,
  symbols: row.symbols,
});

/**
 * News on a symbol that the bot learned of after `sinceIso`, oldest first.
 * It keys on ingest time, not publish time: the feed can deliver an item minutes after its timestamp,
 * and a review must still see it.
 */
export function newsForSymbolSince(db: Db, symbol: string, sinceIso: string): NewsItem[] {
  return db
    .select({ item: news })
    .from(newsSymbols)
    .innerJoin(news, eq(news.id, newsSymbols.newsId))
    .where(and(eq(newsSymbols.symbol, symbol), gt(news.ingestedAt, sinceIso)))
    .orderBy(asc(news.createdAt), asc(news.id))
    .all()
    .map((r) => toItem(r.item));
}

/** How many headlines were published on a symbol in the last 24 hours and the last 7 days. */
export function headlineCounts(db: Db, symbol: string, now: Date): { last24h: number; last7d: number } {
  const dayAgo = new Date(now.getTime() - DAY_MS).toISOString();
  const weekAgo = new Date(now.getTime() - 7 * DAY_MS).toISOString();
  const row = db
    .select({
      last24h: sql<number>`coalesce(sum(case when ${news.createdAt} >= ${dayAgo} then 1 else 0 end), 0)`,
      last7d: sql<number>`count(*)`,
    })
    .from(newsSymbols)
    .innerJoin(news, eq(news.id, newsSymbols.newsId))
    .where(and(eq(newsSymbols.symbol, symbol), gte(news.createdAt, weekAgo)))
    .get();
  return { last24h: Number(row?.last24h ?? 0), last7d: Number(row?.last7d ?? 0) };
}

/**
 * Headlines published per symbol over the last 7 days, for every symbol at once, and how many days that history
 * really spans (the bot may have been collecting news for less than a week).
 */
export function headlineBaseline(db: Db, now: Date): { counts: Map<string, number>; days: number } {
  const weekAgo = new Date(now.getTime() - 7 * DAY_MS).toISOString();
  const rows = db
    .select({ symbol: newsSymbols.symbol, n: sql<number>`count(*)` })
    .from(newsSymbols)
    .innerJoin(news, eq(news.id, newsSymbols.newsId))
    .where(gte(news.createdAt, weekAgo))
    .groupBy(newsSymbols.symbol)
    .all();
  const oldest = db.select({ t: sql<string | null>`min(${news.createdAt})` }).from(news).where(gte(news.createdAt, weekAgo)).get()?.t;
  const span = oldest ? (now.getTime() - new Date(oldest).getTime()) / DAY_MS : 0;
  return { counts: new Map(rows.map((r) => [r.symbol, Number(r.n)])), days: Math.min(7, Math.max(1, span)) };
}
