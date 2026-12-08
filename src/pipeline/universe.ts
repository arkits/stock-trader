import type { TradingClient } from "../alpaca/types";
import { etDate } from "../lib/time";
import type { Now } from "../log/events";

const EXCHANGES = new Set(["NYSE", "NASDAQ", "ARCA", "AMEX", "BATS"]);
const PLAIN_SYMBOL = /^[A-Z]{1,5}$/;

export interface Universe {
  symbols(): Promise<Set<string>>;
}

/**
 * The symbols the bot may trade: active, tradable, listed on a US exchange. Refetched once per New York date.
 * The news feed tags foreign and OTC tickers too, so everything downstream filters against this set.
 */
export function createUniverse(trading: Pick<TradingClient, "getAssets">, now: Now = () => new Date()): Universe {
  let cached: { date: string; symbols: Set<string> } | null = null;
  return {
    async symbols() {
      const date = etDate(now());
      if (cached?.date === date) return cached.symbols;
      try {
        const assets = await trading.getAssets();
        const symbols = new Set(
          assets
            .filter((a) => a.tradable && a.status === "active" && EXCHANGES.has(a.exchange) && PLAIN_SYMBOL.test(a.symbol))
            .map((a) => a.symbol)
        );
        cached = { date, symbols };
        return symbols;
      } catch (err) {
        // Listings barely change day to day; yesterday's list beats failing the run. It is retried on the next call.
        if (cached) return cached.symbols;
        throw err;
      }
    },
  };
}
