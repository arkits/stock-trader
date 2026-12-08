import type { CalendarDay, MarketDataClient, NewsItem } from "../alpaca/types";
import type { Config } from "../config";
import type { Db } from "../db";
import { triagePrompt } from "../decider/prompts";
import { TriageSchema } from "../decider/schemas";
import type { Candidate } from "../decider/types";
import { type Llm, LlmError } from "../llm/types";
import type { EventLog, Now } from "../log/events";
import { listOpenTheses } from "../thesis/store";
import { headlineBaseline, headlineCounts, newsForSymbolSince } from "./news";
import { type MarketContext, type SignalSnapshot, buildSnapshots } from "./signals";

/** Most symbols screened in one run. Bounds the market-data cost of a very busy news day. */
const SCREEN_LIMIT = 600;
/** A move beyond this adds nothing more to the ranking; it mostly means a data glitch or a tiny float. */
const MOVE_CAP_PCT = 20;
/** How many top gainers and how many most-traded stocks the market scan asks for. */
const SCAN_TOP = 50;
/** News interest given to a scanned stock with no fresh headline: half of one headline of its own. */
const SCAN_INTEREST = 0.5;
const DAY_MS = 86_400_000;

/** How far the price has risen on the news, in percent. Until today's session prints, yesterday's move is the reaction. */
function reaction(snap: SignalSnapshot): number {
  // Only a rise counts. The bot never shorts, so a stock falling on its news is not one it can use, and ranking it
  // up by the size of its drop would only take a triage slot from a stock that might qualify.
  const up = (pct: number | null) => Math.max(0, pct ?? 0);
  const today = up(snap.price.dayPct);
  return snap.volume.today === null ? Math.max(today, up(snap.price.prevDayPct)) : today;
}

/**
 * Turns this run's new headlines into at most a few symbols worth a drafting call:
 * hard filters in code, then one cheap model call to judge whether the news matters.
 */
export async function discover(
  deps: { db: Db; llm: Llm; log: EventLog; marketData: MarketDataClient; config: Config; now: Now },
  a: {
    runId: number;
    newItems: NewsItem[];
    session: CalendarDay | null;
    market: MarketContext;
    companyOf: (symbol: string) => string | null;
    /** The tradable universe. Scanned symbols outside it are dropped. */
    tradable: Set<string>;
  }
): Promise<Candidate[]> {
  const { db, log } = deps;
  const limits = deps.config.discovery;
  const open = listOpenTheses(db);
  const watching = open.filter((t) => t.status === "watching").length;
  if (watching >= limits.maxWatching) {
    log.emit({ type: "discovery.skipped", message: `${watching} watching theses, the cap is ${limits.maxWatching}`, data: { watching } });
    return [];
  }

  const taken = new Set([...open.map((t) => t.symbol), ...limits.excludeSymbols]);
  const bySymbol = new Map<string, NewsItem[]>();
  for (const item of a.newItems) {
    for (const symbol of item.symbols) {
      if (taken.has(symbol)) continue;
      const list = bySymbol.get(symbol) ?? [];
      list.push(item);
      bySymbol.set(symbol, list);
    }
  }

  // Market scan: today's gainers and most-traded stocks are in play even when the news feed missed them.
  const scanned = new Set<string>();
  if (limits.scanMarket && a.session) {
    try {
      const dayAgo = new Date(deps.now().getTime() - DAY_MS).toISOString();
      for (const symbol of await deps.marketData.getMarketMovers(SCAN_TOP)) {
        if (taken.has(symbol) || bySymbol.has(symbol) || !a.tradable.has(symbol)) continue;
        scanned.add(symbol);
        bySymbol.set(symbol, newsForSymbolSince(db, symbol, dayAgo));
      }
    } catch (err) {
      log.emit({ type: "discovery.scan_failed", level: "warn", message: err instanceof Error ? err.message : String(err) });
    }
  }
  if (bySymbol.size === 0) return [];

  // News interest: how much of this run's news is really about the symbol, against how much it usually gets.
  // A headline shared by five tickers counts a fifth for each, so a broker named in other companies' analyst notes
  // does not crowd out a company with one headline of its own; the log keeps ten headlines from counting ten times one.
  const baseline = headlineBaseline(db, deps.now());
  const newest = (items: NewsItem[]) => items.reduce((max, n) => (n.createdAt > max ? n.createdAt : max), "");
  const byInterest = [...bySymbol.entries()]
    .map(([symbol, news]) => {
      const weight = news.reduce((sum, n) => sum + 1 / Math.max(1, n.symbols.length), 0);
      const usualPerDay = Math.max(0, (baseline.counts.get(symbol) ?? 0) - news.length) / baseline.days;
      return {
        symbol,
        news: [...news].sort((x, y) => x.createdAt.localeCompare(y.createdAt)),
        newest: newest(news),
        interest: scanned.has(symbol) && news.length === 0 ? SCAN_INTEREST : Math.log2(1 + weight) / (1 + usualPerDay),
      };
    })
    .sort((x, y) => y.interest - x.interest || y.newest.localeCompare(x.newest) || x.symbol.localeCompare(y.symbol))
    .slice(0, SCREEN_LIMIT);

  // Screen all of them with light market data: the hard filters, and whether the price is reacting.
  const screen = await buildSnapshots(deps, byInterest.map((r) => r.symbol), {}, a.session, { light: true });
  const dropped: Array<{ symbol: string; reason: string }> = [];
  const passed = byInterest
    .filter((r) => {
      const snap = screen.snapshots[r.symbol]!;
      const reason =
        snap.price.last === null ? "no_price"
        : snap.price.last < limits.minPrice ? "price_below_min"
        : snap.volume.avgDollarVolume20d === null ? "no_volume_history"
        : snap.volume.avgDollarVolume20d < limits.minAvgDollarVolume ? "dollar_volume_below_min"
        : null;
      if (reason) dropped.push({ symbol: r.symbol, reason });
      return reason === null;
    })
    // News with a price reaction is a stock in play; news the market shrugged at usually is not.
    .map((r) => ({ ...r, score: r.interest * (1 + Math.min(reaction(screen.snapshots[r.symbol]!), MOVE_CAP_PCT)) }))
    .sort((x, y) => y.score - x.score || y.newest.localeCompare(x.newest) || x.symbol.localeCompare(y.symbol));
  if (dropped.length) {
    const counts: Record<string, number> = {};
    for (const d of dropped) counts[d.reason] = (counts[d.reason] ?? 0) + 1;
    log.emit({
      type: "discovery.filtered",
      message: `${dropped.length} of ${byInterest.length} symbols dropped by price and liquidity filters`,
      data: { counts, dropped: dropped.slice(0, 100), withNews: bySymbol.size - scanned.size, scanned: scanned.size, screened: byInterest.length },
    });
  }

  const sent = passed.slice(0, limits.maxTriageCandidates);
  if (sent.length === 0) return [];
  const { snapshots } = await buildSnapshots(deps, sent.map((c) => c.symbol), {}, a.session);
  const now = deps.now();
  const prompt = triagePrompt({
    now,
    market: a.market,
    candidates: sent.map((c) => ({ ...c, company: a.companyOf(c.symbol), source: scanned.has(c.symbol) ? "scan" : "news", counts: headlineCounts(db, c.symbol, now), snapshot: snapshots[c.symbol]! })),
  });

  let items: Array<{ symbol: string; sameCompany: boolean; pick: boolean; material: boolean; direction: string; novelty: string; reason: string }>;
  try {
    const result = await deps.llm.generate({ tier: "cheap", purpose: "triage", ...prompt, schema: TriageSchema }, a.runId);
    items = result.data.items;
  } catch (err) {
    if (!(err instanceof LlmError)) throw err;
    log.emit({ type: "triage.failed", level: "warn", message: `${err.kind}: ${err.message}`, data: { symbols: sent.map((c) => c.symbol) } });
    return [];
  }

  // The model may only choose among the symbols it was shown. Anything else is a hallucination or planted by news text.
  const sentBySymbol = new Map(sent.map((c) => [c.symbol, c]));
  const room = Math.min(limits.maxDraftsPerRun, limits.maxWatching - watching);
  const selected: Candidate[] = [];
  for (const item of items) {
    const known = sentBySymbol.get(item.symbol);
    if (!known) {
      log.emit({
        type: "triage.unknown_symbol", level: "warn", symbol: item.symbol,
        message: "the model returned a symbol it was not given; ignored", data: item,
      });
      continue;
    }
    // A headline about another company that shares the ticker must never become a trade, whatever else the model said.
    const wanted = item.sameCompany && item.pick && item.direction === "bullish";
    if (wanted && selected.length < room && !selected.some((c) => c.symbol === item.symbol)) {
      selected.push({ symbol: known.symbol, company: a.companyOf(known.symbol), news: known.news, snapshot: snapshots[known.symbol]! });
    }
  }
  log.emit({
    type: "triage.result",
    message: `${items.length} triaged, ${selected.length} selected for drafting`,
    data: { items, selected: selected.map((c) => c.symbol), scanned: [...scanned].filter((s) => sentBySymbol.has(s)) },
  });
  return selected;
}
