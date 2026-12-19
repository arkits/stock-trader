import type { Bar } from "../alpaca/types";
import { type Db, schema } from "../db";
import type { Candidate } from "../decider/types";
import { pct } from "../pipeline/indicators";
import { computeSnapshot, NO_MARKET, type SignalSnapshot } from "../pipeline/signals";
import { lastReviews, listOpenTheses } from "../thesis/store";
import type { Archive, Frame } from "./archive";
import { minute } from "./broker";

function aggregate(rows: Bar[]): Bar {
  return {
    t: rows[0]!.t, o: rows[0]!.o, c: rows.at(-1)!.c, h: Math.max(...rows.map((b) => b.h)),
    l: Math.min(...rows.map((b) => b.l)), v: rows.reduce((v, b) => v + b.v, 0),
  };
}

/** Only completed sessions and minutes. Never use a historical daily bar's final high/close before the close. */
export function history(archive: Archive, frame: Frame, symbol: string, at: number) {
  const { date, open } = frame.session;
  const daily = (archive.daily[symbol] ?? []).filter((b) => b.t.slice(0, 10) < date).slice(-260);
  const today = (archive.minutes[symbol] ?? []).filter((b) => b.t.slice(0, 10) === date && Date.parse(b.t) + minute <= at);
  if (today.length) daily.push(aggregate(today));
  const groups = new Map<number, Bar[]>();
  for (const bar of today) {
    const bucket = Math.floor((Date.parse(bar.t) - Date.parse(open)) / (15 * minute));
    if (!groups.has(bucket)) groups.set(bucket, []);
    groups.get(bucket)!.push(bar);
  }
  const sessionBars = [...groups.values()].map(aggregate);
  return { daily, sessionBars, intraday: sessionBars.slice(-8) };
}

const analyst = /\b(upgrad(?:e[ds]?|ing)|downgrad(?:e[ds]?|ing)|price target|initiates? coverage|reiterates?|maintains? (?:buy|hold|sell|outperform))\b/i;

export function inputs(db: Db, archive: Archive, frame: Frame, excludeAnalyst: boolean) {
  const market = frame.calls[0]?.input.market ?? NO_MARKET;
  const candidates: Candidate[] = [];
  const openTheses = listOpenTheses(db);
  const snapshots: Record<string, SignalSnapshot> = {};
  const names = new Map<string, string | null>();
  const now = new Date(frame.calls[0]?.input.now ?? frame.at);
  const at = Date.parse(frame.decisionAt);
  if (now.getTime() > at) throw new Error(`Invalid decision time on run ${frame.id}`);
  let excluded = 0;
  for (const { symbol, input, purpose } of frame.calls) {
    const { snapshot } = input;
    if (Date.parse(input.now) > at || (snapshot && Date.parse(snapshot.asOf) > at)) throw new Error(`Future snapshot on run ${frame.id}`);
    const company = input.company ?? input.thesis?.company ?? null;
    names.set(symbol, company);
    if (snapshot) snapshots[symbol] = snapshot;
    // Visibility is established by the original prompt, never the publication date alone.
    const news = input.news.map((n) => ({ ...n, symbols: [symbol], url: "" }));
    for (const item of news) {
      db.insert(schema.news).values({ ...item, ingestedAt: now.toISOString(), runId: frame.id }).onConflictDoNothing().run();
      db.insert(schema.newsSymbols).values({ newsId: item.id, symbol }).onConflictDoNothing().run();
    }
    if (purpose !== "thesis.draft" || !snapshot || openTheses.some((t) => t.symbol === symbol)) continue;
    if (excludeAnalyst && news.length && news.every((n) => analyst.test(n.headline))) { excluded++; continue; }
    candidates.push({ symbol, company, news, snapshot });
  }
  for (const thesis of openTheses) {
    const { symbol, enteredAt, catalystPrice } = thesis;
    const original = snapshots[symbol];
    const priceAtLastReview = lastReviews(db, thesis.id, 1)[0]?.price ?? null;
    const bars = history(archive, frame, symbol, now.getTime());
    if (!original) {
      snapshots[symbol] = computeSnapshot({
        ...bars, symbol, enteredAt, priceAtLastReview, priceAtCatalyst: catalystPrice,
        now, session: frame.session, last: null, quote: null, market,
      });
      continue;
    }
    const last = original.price.last;
    const closes = bars.daily.filter((b) => enteredAt && b.t.slice(0, 10) > enteredAt.slice(0, 10) && b.t.slice(0, 10) < frame.session.date).map((b) => b.c);
    if (last !== null) closes.push(last);
    snapshots[symbol] = { ...original, price: {
      ...original.price, sinceReviewPct: pct(priceAtLastReview, last), sinceCatalystPct: pct(catalystPrice, last),
      highSinceEntry: enteredAt && closes.length ? Math.max(...closes) : null,
    } };
  }
  return { market, snapshots, openTheses, candidates, now, companyOf: (symbol: string) => names.get(symbol) ?? null, excluded };
}
