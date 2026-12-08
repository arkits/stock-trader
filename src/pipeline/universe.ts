import type { TradingClient } from "../alpaca/types";
import { etDate } from "../lib/time";
import type { Now } from "../log/events";

const EXCHANGES = new Set(["NYSE", "NASDAQ", "ARCA", "AMEX", "BATS"]);
const PLAIN_SYMBOL = /^[A-Z]{1,5}$/;

export interface Universe {
  symbols(): Promise<Set<string>>;
  /** Listed company name per tradable symbol. A symbol whose asset had no name is missing. */
  names(): Promise<Map<string, string>>;
}

/**
 * The symbols the bot may trade: active, tradable, listed on a US exchange. Refetched once per New York date.
 * The news feed tags foreign and OTC tickers too, so everything downstream filters against this set.
 */
export function createUniverse(trading: Pick<TradingClient, "getAssets">, now: Now = () => new Date()): Universe {
  type Listing = { date: string; symbols: Set<string>; names: Map<string, string> };
  let cached: Listing | null = null;
  async function load(): Promise<Listing> {
    const date = etDate(now());
    if (cached?.date === date) return cached;
    try {
      const listed = (await trading.getAssets()).filter(
        (a) => a.tradable && a.status === "active" && EXCHANGES.has(a.exchange) && PLAIN_SYMBOL.test(a.symbol)
      );
      cached = {
        date,
        symbols: new Set(listed.map((a) => a.symbol)),
        names: new Map(listed.filter((a) => a.name).map((a) => [a.symbol, a.name!])),
      };
      return cached;
    } catch (err) {
      // Listings barely change day to day; yesterday's list beats failing the run. It is retried on the next call.
      if (cached) return cached;
      throw err;
    }
  }
  return {
    symbols: async () => (await load()).symbols,
    names: async () => (await load()).names,
  };
}
