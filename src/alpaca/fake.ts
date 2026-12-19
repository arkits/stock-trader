import { AlpacaError } from "./types";
import type {
  Account, Asset, Bar, BrokerOrder, CalendarDay, MarketClock, MarketDataClient, NewsClient, NewsItem, OrderRequest, Position,
  Quote, TradingClient,
} from "./types";

export type FakeState = {
  account: Account;
  positions: Position[];
  orders: BrokerOrder[];
  clock: MarketClock;
  calendar: CalendarDay[];
  assets: Asset[];
  dailyBars: Record<string, Bar[]>;
  intradayBars: Record<string, Bar[]>;
  trades: Record<string, number>;
  quotes: Record<string, Quote>;
  /** When the last trade printed, per symbol. Defaults to the clock's now. */
  tradeTimes: Record<string, string>;
  news: NewsItem[];
  /** How buys and market sells fill. Stop and limit-sell orders always rest. */
  /** What getMarketMovers returns. */
  movers: string[];
  fillMode: "full" | "none" | { partial: number };
  /** Real paper accounts may sell short. Off by default, so a sell of shares that are not held is refused. */
  allowShort: boolean;
  /**
   * Like Alpaca's wash-trade check: an order is refused while an order on the other side of the same symbol is open
   * and either of the two is a market or stop order.
   */
  rejectOpposite: boolean;
  /** Makes the named method throw once. */
  failNext: Partial<Record<keyof TradingClient, AlpacaError>>;
};

const OPEN_STATUSES = new Set(["new", "accepted", "partially_filled"]);
export const isOpenStatus = (status: string): boolean => OPEN_STATUSES.has(status);

/** In-memory broker for pipeline tests. Mutate `state` between calls to stage scenarios. */
export function createFakeAlpaca(init: Partial<FakeState> = {}): {
  trading: TradingClient;
  marketData: MarketDataClient;
  news: NewsClient;
  state: FakeState;
  applyFill: (order: BrokerOrder, qty: number, price: number) => void;
} {
  const state: FakeState = {
    account: { equity: 100_000, lastEquity: 100_000, cash: 100_000, tradingBlocked: false },
    positions: [],
    orders: [],
    clock: {
      isOpen: true,
      now: "2026-12-08T15:00:00.000Z",
      nextOpen: "2026-12-09T14:30:00.000Z",
      nextClose: "2026-12-08T21:00:00.000Z",
    },
    calendar: [{ date: "2026-12-08", open: "2026-12-08T14:30:00.000Z", close: "2026-12-08T21:00:00.000Z" }],
    assets: [],
    dailyBars: {},
    intradayBars: {},
    trades: {},
    quotes: {},
    tradeTimes: {},
    news: [],
    movers: [],
    fillMode: "full",
    allowShort: false,
    rejectOpposite: true,
    failNext: {},
    ...init,
  };
  let nextId = 1;

  function maybeFail(method: keyof TradingClient): void {
    const err = state.failNext[method];
    if (err) {
      delete state.failNext[method];
      throw err;
    }
  }

  function applyFill(order: BrokerOrder, qty: number, price: number): void {
    if (qty <= 0) return;
    order.filledQty = qty;
    order.filledAvgPrice = price;
    order.filledAt = state.clock.now;
    order.status = qty >= order.qty ? "filled" : "partially_filled";

    const existing = state.positions.find((p) => p.symbol === order.symbol);
    if (order.side === "buy") {
      state.account.cash -= qty * price;
      if (existing) {
        const total = existing.qty + qty;
        existing.avgEntryPrice = (existing.avgEntryPrice * existing.qty + price * qty) / total;
        existing.qty = total;
        existing.currentPrice = price;
        existing.marketValue = total * price;
        existing.unrealizedPlPct = (price / existing.avgEntryPrice - 1) * 100;
      } else {
        state.positions.push({
          symbol: order.symbol, qty, avgEntryPrice: price, marketValue: qty * price, currentPrice: price, unrealizedPlPct: 0,
        });
      }
    } else if (existing) {
      state.account.cash += qty * price;
      existing.qty -= qty;
      existing.currentPrice = price;
      existing.marketValue = existing.qty * price;
      if (existing.qty === 0) state.positions = state.positions.filter((p) => p !== existing);
    } else {
      // Only reachable with allowShort: selling what is not held opens a short.
      state.account.cash += qty * price;
      state.positions.push({ symbol: order.symbol, qty: -qty, avgEntryPrice: price, marketValue: -qty * price, currentPrice: price, unrealizedPlPct: 0 });
    }
  }

  const trading: TradingClient = {
    async getAccount() {
      maybeFail("getAccount");
      return { ...state.account };
    },
    async getPositions() {
      maybeFail("getPositions");
      return state.positions.map((p) => ({ ...p }));
    },
    async getOpenOrders() {
      maybeFail("getOpenOrders");
      return state.orders.filter((o) => isOpenStatus(o.status)).map((o) => ({ ...o }));
    },
    async getOrder(id) {
      maybeFail("getOrder");
      const order = state.orders.find((o) => o.id === id);
      if (!order) throw new AlpacaError(404, `order ${id} not found`);
      return { ...order };
    },
    async getOrderByClientId(clientOrderId) {
      maybeFail("getOrderByClientId");
      const order = state.orders.find((o) => o.clientOrderId === clientOrderId);
      return order ? { ...order } : null;
    },
    async submitOrder(req: OrderRequest) {
      maybeFail("submitOrder");
      if (state.orders.some((o) => o.clientOrderId === req.clientOrderId)) {
        throw new AlpacaError(422, "client_order_id must be unique");
      }
      const isOrderOrStop = (type: string) => type === "market" || type === "stop";
      const opposite = state.orders.find((o) => o.symbol === req.symbol && o.side !== req.side && isOpenStatus(o.status));
      if (state.rejectOpposite && opposite && (isOrderOrStop(req.type) || isOrderOrStop(opposite.type))) {
        throw new AlpacaError(403, "potential wash trade detected. use complex orders");
      }
      if (req.side === "sell" && !state.allowShort) {
        const held = state.positions.find((p) => p.symbol === req.symbol)?.qty ?? 0;
        const reserved = state.orders
          .filter((o) => o.symbol === req.symbol && o.side === "sell" && isOpenStatus(o.status))
          .reduce((sum, o) => sum + (o.qty - o.filledQty), 0);
        if (req.qty > held - reserved) {
          throw new AlpacaError(403, `insufficient qty available for order (requested: ${req.qty}, available: ${held - reserved})`);
        }
      }

      const order: BrokerOrder = {
        id: `fake-${nextId++}`,
        clientOrderId: req.clientOrderId,
        symbol: req.symbol,
        side: req.side,
        type: req.type,
        qty: req.qty,
        limitPrice: req.limitPrice ?? null,
        stopPrice: req.stopPrice ?? null,
        status: "accepted",
        filledQty: 0,
        filledAvgPrice: null,
        submittedAt: state.clock.now,
        filledAt: null,
      };
      state.orders.push(order);

      const fills = req.side === "buy" ? req.type !== "stop" : req.type === "market";
      if (fills && state.fillMode !== "none") {
        const price = state.trades[req.symbol] ?? req.limitPrice ?? 0;
        const qty = state.fillMode === "full" ? req.qty : Math.min(state.fillMode.partial, req.qty);
        applyFill(order, qty, price);
      }
      return { ...order };
    },
    async cancelOrder(id) {
      maybeFail("cancelOrder");
      const order = state.orders.find((o) => o.id === id);
      if (!order) throw new AlpacaError(404, `order ${id} not found`);
      if (!isOpenStatus(order.status)) throw new AlpacaError(422, `order ${id} is not cancelable`);
      order.status = "canceled";
    },
    async getClock() {
      maybeFail("getClock");
      return { ...state.clock };
    },
    async getCalendar(start, end) {
      maybeFail("getCalendar");
      return state.calendar.filter((d) => d.date >= start && d.date <= end).map((d) => ({ ...d }));
    },
    async getAssets() {
      maybeFail("getAssets");
      return state.assets.map((a) => ({ ...a }));
    },
  };

  function pick<T>(source: Record<string, T>, symbols: string[]): Record<string, T> {
    const out: Record<string, T> = {};
    for (const s of symbols) if (source[s] !== undefined) out[s] = source[s]!;
    return out;
  }

  const marketData: MarketDataClient = {
    async getDailyBars(symbols, days) {
      const out = pick(state.dailyBars, symbols);
      for (const s of Object.keys(out)) out[s] = out[s]!.slice(-days);
      return out;
    },
    async getIntradayBars(symbols, count) {
      const out = pick(state.intradayBars, symbols);
      for (const s of Object.keys(out)) out[s] = out[s]!.slice(-count);
      return out;
    },
    async getLatestTrades(symbols) {
      return pick(state.trades, symbols);
    },
    async getLatestQuotes(symbols) {
      return pick(state.quotes, symbols);
    },
    async getPriceEvidence(symbol) {
      const price = state.trades[symbol];
      const quote = state.quotes[symbol];
      return {
        trade: price === undefined ? null : { price, at: state.tradeTimes[symbol] ?? state.clock.now },
        quote: quote ? { ...quote, at: state.clock.now } : null,
      };
    },
    async getMarketMovers(top) {
      return state.movers.slice(0, top);
    },
  };

  const news: NewsClient = {
    async getNewsSince(sinceIso, maxItems) {
      return state.news
        .filter((n) => n.createdAt >= sinceIso)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id)
        .slice(0, maxItems)
        .map((n) => ({ ...n, symbols: [...n.symbols] }));
    },
  };

  return { trading, marketData, news, state, applyFill };
}
