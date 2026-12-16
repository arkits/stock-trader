import type { Config } from "../config";
import type { Now } from "../log/events";
import { DATA_URL, chunk, createHttp } from "./http";
import type { Bar, MarketDataClient, Quote } from "./types";

const CHUNK = 100;
const DAY_MS = 86_400_000;
/** The free plan only serves consolidated (SIP) data older than 15 minutes. */
const SIP_DELAY_MS = 16 * 60_000;

type BarsPage = { bars: Record<string, Bar[]> | null; next_page_token: string | null };

export function createMarketDataClient(
  cfg: Config["alpaca"],
  fetchFn: typeof fetch = fetch,
  now: Now = () => new Date()
): MarketDataClient {
  const http = createHttp(cfg, fetchFn);

  async function bars(symbols: string[], query: Record<string, string | number>, keep: number): Promise<Record<string, Bar[]>> {
    const out: Record<string, Bar[]> = {};
    for (const group of chunk(symbols, CHUNK)) {
      let pageToken: string | undefined;
      do {
        const page = await http<BarsPage>(DATA_URL, "/v2/stocks/bars", {
          query: { ...query, symbols: group.join(","), limit: 10000, sort: "asc", page_token: pageToken },
        });
        for (const [symbol, rows] of Object.entries(page.bars ?? {})) {
          (out[symbol] ??= []).push(...rows.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v })));
        }
        pageToken = page.next_page_token ?? undefined;
      } while (pageToken);
    }
    for (const symbol of Object.keys(out)) out[symbol] = out[symbol]!.slice(-keep);
    return out;
  }

  return {
    getDailyBars(symbols, days) {
      if (symbols.length === 0) return Promise.resolve({});
      const t = now().getTime();
      // Calendar days back that are sure to hold `days` sessions, weekends and holidays included.
      const start = new Date(t - (Math.ceil(days * 1.5) + 10) * DAY_MS).toISOString();
      const end = new Date(t - SIP_DELAY_MS).toISOString();
      return bars(symbols, { timeframe: "1Day", feed: "sip", adjustment: "split", start, end }, days);
    },

    getIntradayBars(symbols, count) {
      if (symbols.length === 0) return Promise.resolve({});
      // Without a start the API returns nothing; reach back far enough to span a long weekend.
      const daysBack = Math.ceil(count / 26) + 5;
      const start = new Date(now().getTime() - daysBack * DAY_MS).toISOString();
      return bars(symbols, { timeframe: "15Min", feed: "iex", start }, count);
    },

    async getLatestTrades(symbols) {
      const out: Record<string, number> = {};
      for (const group of chunk(symbols, CHUNK)) {
        const res = await http<{ trades: Record<string, { p: number }> | null }>(DATA_URL, "/v2/stocks/trades/latest", {
          query: { symbols: group.join(","), feed: "iex" },
        });
        for (const [symbol, t] of Object.entries(res.trades ?? {})) out[symbol] = t.p;
      }
      return out;
    },

    async getPriceEvidence(symbol) {
      const query = { symbols: symbol, feed: "iex" };
      const [trades, quotes] = await Promise.all([
        http<{ trades: Record<string, { p: number; t: string }> | null }>(DATA_URL, "/v2/stocks/trades/latest", { query }),
        http<{ quotes: Record<string, { bp: number; ap: number; t: string }> | null }>(DATA_URL, "/v2/stocks/quotes/latest", { query }),
      ]);
      const t = trades.trades?.[symbol];
      const q = quotes.quotes?.[symbol];
      return { trade: t ? { price: t.p, at: t.t } : null, quote: q ? { bid: q.bp, ask: q.ap, at: q.t } : null };
    },

    async getMarketMovers(top) {
      const [movers, actives] = await Promise.all([
        http<{ gainers: Array<{ symbol: string }> | null }>(DATA_URL, "/v1beta1/screener/stocks/movers", { query: { top } }),
        http<{ most_actives: Array<{ symbol: string }> | null }>(DATA_URL, "/v1beta1/screener/stocks/most-actives", { query: { by: "trades", top } }),
      ]);
      return [...new Set([...(movers.gainers ?? []), ...(actives.most_actives ?? [])].map((m) => m.symbol))];
    },

    async getLatestQuotes(symbols) {
      const out: Record<string, Quote> = {};
      for (const group of chunk(symbols, CHUNK)) {
        const res = await http<{ quotes: Record<string, { bp: number; ap: number }> | null }>(DATA_URL, "/v2/stocks/quotes/latest", {
          query: { symbols: group.join(","), feed: "iex" },
        });
        for (const [symbol, q] of Object.entries(res.quotes ?? {})) out[symbol] = { bid: q.bp, ask: q.ap };
      }
      return out;
    },
  };
}
