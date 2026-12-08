import type { CalendarDay, MarketDataClient, NewsItem } from "../alpaca/types";
import type { Config } from "../config";
import type { Db } from "../db";
import { triagePrompt } from "../decider/prompts";
import { TriageSchema } from "../decider/schemas";
import type { Candidate } from "../decider/types";
import { type Llm, LlmError } from "../llm/types";
import type { EventLog, Now } from "../log/events";
import { listOpenTheses } from "../thesis/store";
import { headlineCounts } from "./news";
import { type MarketContext, buildSnapshots } from "./signals";

/** How many symbols get market data before the liquidity filter. Bounds the cost of a busy news day. */
const PREFILTER_LIMIT = 40;

/**
 * Turns this run's new headlines into at most a few symbols worth a drafting call:
 * hard filters in code, then one cheap model call to judge whether the news matters.
 */
export async function discover(
  deps: { db: Db; llm: Llm; log: EventLog; marketData: MarketDataClient; config: Config; now: Now },
  a: { runId: number; newItems: NewsItem[]; session: CalendarDay | null; market: MarketContext }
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
  if (bySymbol.size === 0) return [];

  const newest = (items: NewsItem[]) => items.reduce((max, n) => (n.createdAt > max ? n.createdAt : max), "");
  const ranked = [...bySymbol.entries()]
    .map(([symbol, news]) => ({ symbol, news: [...news].sort((x, y) => x.createdAt.localeCompare(y.createdAt)), newest: newest(news) }))
    .sort((x, y) => y.news.length - x.news.length || y.newest.localeCompare(x.newest) || x.symbol.localeCompare(y.symbol))
    .slice(0, PREFILTER_LIMIT);

  const { snapshots } = await buildSnapshots(deps, ranked.map((r) => r.symbol), {}, a.session);

  const dropped: Array<{ symbol: string; reason: string }> = [];
  const passed = ranked.filter((r) => {
    const snap = snapshots[r.symbol]!;
    const reason =
      snap.price.last === null ? "no_price"
      : snap.price.last < limits.minPrice ? "price_below_min"
      : snap.volume.avgDollarVolume20d === null ? "no_volume_history"
      : snap.volume.avgDollarVolume20d < limits.minAvgDollarVolume ? "dollar_volume_below_min"
      : null;
    if (reason) dropped.push({ symbol: r.symbol, reason });
    return reason === null;
  });
  if (dropped.length) {
    log.emit({
      type: "discovery.filtered",
      message: `${dropped.length} of ${ranked.length} symbols dropped by price and liquidity filters`,
      data: { dropped, considered: bySymbol.size },
    });
  }

  const sent = passed.slice(0, limits.maxTriageCandidates);
  if (sent.length === 0) return [];
  const now = deps.now();
  const prompt = triagePrompt({
    now,
    market: a.market,
    candidates: sent.map((c) => ({ ...c, counts: headlineCounts(db, c.symbol, now), snapshot: snapshots[c.symbol]! })),
  });

  let items: Array<{ symbol: string; material: boolean; direction: string; novelty: string; reason: string }>;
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
    const wanted = item.material && item.direction === "bullish" && item.novelty === "new";
    if (wanted && selected.length < room && !selected.some((c) => c.symbol === item.symbol)) {
      selected.push({ symbol: known.symbol, news: known.news, snapshot: snapshots[known.symbol]! });
    }
  }
  log.emit({
    type: "triage.result",
    message: `${items.length} triaged, ${selected.length} selected for drafting`,
    data: { items, selected: selected.map((c) => c.symbol) },
  });
  return selected;
}
