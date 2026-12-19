export type Account = {
  equity: number; lastEquity: number; cash: number; tradingBlocked: boolean;
  /** What can be bought without borrowing. Mirrors never spend more than this. */
  nonMarginBuyingPower?: number;
};

export type Position = {
  symbol: string;
  qty: number;
  avgEntryPrice: number;
  marketValue: number;
  currentPrice: number;
  /** Percent, e.g. 3.2 for +3.2%. */
  unrealizedPlPct: number;
};

export type OrderType = "market" | "limit" | "stop";

export type BrokerOrder = {
  id: string;
  clientOrderId: string;
  symbol: string;
  side: "buy" | "sell";
  type: OrderType;
  qty: number;
  limitPrice: number | null;
  stopPrice: number | null;
  status: string;
  filledQty: number;
  filledAvgPrice: number | null;
  submittedAt: string;
  filledAt: string | null;
};

export type OrderRequest = {
  clientOrderId: string;
  symbol: string;
  side: "buy" | "sell";
  type: OrderType;
  qty: number;
  limitPrice?: number;
  stopPrice?: number;
  timeInForce: "day" | "gtc";
};

export type MarketClock = { isOpen: boolean; now: string; nextOpen: string; nextClose: string };

/** One trading session. `open` and `close` are UTC ISO instants. */
export type CalendarDay = { date: string; open: string; close: string };

/** `name` is the listed company name, such as "Apple Inc. Common Stock". */
export type Asset = { symbol: string; name?: string; tradable: boolean; status: string; exchange: string };

export type Bar = { t: string; o: number; h: number; l: number; c: number; v: number };

export type Quote = { bid: number; ask: number };

/** The newest trade and quote of one symbol with the exchange's timestamps, so the reader can tell how old they are. */
export type PriceEvidence = { trade: { price: number; at: string } | null; quote: (Quote & { at: string }) | null };

export type NewsItem = {
  id: number;
  createdAt: string;
  headline: string;
  summary: string;
  source: string;
  url: string;
  symbols: string[];
};

export class AlpacaError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
    this.name = "AlpacaError";
  }
}

export interface TradingClient {
  getAccount(): Promise<Account>;
  getPositions(): Promise<Position[]>;
  getOpenOrders(): Promise<BrokerOrder[]>;
  getOrder(id: string): Promise<BrokerOrder>;
  getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null>;
  submitOrder(req: OrderRequest): Promise<BrokerOrder>;
  cancelOrder(id: string): Promise<void>;
  getClock(): Promise<MarketClock>;
  getCalendar(start: string, end: string): Promise<CalendarDay[]>;
  getAssets(): Promise<Asset[]>;
}

export interface MarketDataClient {
  /** Last `days` daily bars per symbol, oldest first. */
  getDailyBars(symbols: string[], days: number): Promise<Record<string, Bar[]>>;
  /** Last `count` 15-minute bars per symbol, oldest first. */
  getIntradayBars(symbols: string[], count: number): Promise<Record<string, Bar[]>>;
  getLatestTrades(symbols: string[]): Promise<Record<string, number>>;
  getLatestQuotes(symbols: string[]): Promise<Record<string, Quote>>;
  /** Trade and quote together, each with its time. For the check right before a buy. */
  getPriceEvidence(symbol: string): Promise<PriceEvidence>;
  /** Today's top percentage gainers and most-traded symbols, deduplicated, gainers first. Unfiltered: includes warrants and pennies. */
  getMarketMovers(top: number): Promise<string[]>;
}

export interface NewsClient {
  /** News created at or after `sinceIso`, oldest first, at most `maxItems`. */
  getNewsSince(sinceIso: string, maxItems: number): Promise<NewsItem[]>;
}
