import type { Config } from "../config";
import { etWallTimeToUtc } from "../lib/time";
import { createHttp } from "./http";
import { AlpacaError } from "./types";
import type { Account, Asset, BrokerOrder, CalendarDay, MarketClock, OrderRequest, Position, TradingClient } from "./types";

type RawOrder = {
  id: string; client_order_id: string; symbol: string; side: "buy" | "sell"; type: string; qty: string | null;
  limit_price: string | null; stop_price: string | null; status: string; filled_qty: string | null;
  filled_avg_price: string | null; submitted_at: string | null; created_at?: string; filled_at: string | null;
};

const num = (v: string | number | null | undefined): number => (v == null ? 0 : Number(v));
const numOrNull = (v: string | number | null | undefined): number | null => (v == null ? null : Number(v));
const iso = (v: string): string => new Date(v).toISOString();

export function mapOrder(o: RawOrder): BrokerOrder {
  return {
    id: o.id,
    clientOrderId: o.client_order_id,
    symbol: o.symbol,
    side: o.side,
    type: o.type as BrokerOrder["type"],
    qty: num(o.qty),
    limitPrice: numOrNull(o.limit_price),
    stopPrice: numOrNull(o.stop_price),
    status: o.status,
    filledQty: num(o.filled_qty),
    filledAvgPrice: numOrNull(o.filled_avg_price),
    submittedAt: iso(o.submitted_at ?? o.created_at ?? new Date(0).toISOString()),
    filledAt: o.filled_at ? iso(o.filled_at) : null,
  };
}

export function createTradingClient(cfg: Config["alpaca"], fetchFn: typeof fetch = fetch): TradingClient {
  const http = createHttp(cfg, fetchFn);
  const base = cfg.baseUrl;

  return {
    async getAccount(): Promise<Account> {
      const a = await http<{ equity: string; last_equity: string; cash: string; trading_blocked: boolean; account_blocked?: boolean; non_marginable_buying_power?: string }>(base, "/v2/account");
      return {
        equity: num(a.equity), lastEquity: num(a.last_equity), cash: num(a.cash), tradingBlocked: Boolean(a.trading_blocked || a.account_blocked),
        ...(a.non_marginable_buying_power == null ? {} : { nonMarginBuyingPower: num(a.non_marginable_buying_power) }),
      };
    },

    async getPositions(): Promise<Position[]> {
      const rows = await http<Array<Record<string, string>>>(base, "/v2/positions");
      return rows.map((p) => ({
        symbol: p.symbol!,
        qty: num(p.qty),
        avgEntryPrice: num(p.avg_entry_price),
        marketValue: num(p.market_value),
        currentPrice: num(p.current_price),
        unrealizedPlPct: Math.round(num(p.unrealized_plpc) * 1e6) / 1e4,
      }));
    },

    async getOpenOrders(): Promise<BrokerOrder[]> {
      const rows = await http<RawOrder[]>(base, "/v2/orders", { query: { status: "open", limit: 500 } });
      return rows.map(mapOrder);
    },

    async getOrder(id: string): Promise<BrokerOrder> {
      return mapOrder(await http<RawOrder>(base, `/v2/orders/${encodeURIComponent(id)}`));
    },

    async getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null> {
      try {
        return mapOrder(
          await http<RawOrder>(base, "/v2/orders:by_client_order_id", { query: { client_order_id: clientOrderId } })
        );
      } catch (err) {
        if (err instanceof AlpacaError && err.status === 404) return null;
        throw err;
      }
    },

    async submitOrder(req: OrderRequest): Promise<BrokerOrder> {
      const body: Record<string, string> = {
        client_order_id: req.clientOrderId,
        symbol: req.symbol,
        side: req.side,
        type: req.type,
        qty: String(req.qty),
        time_in_force: req.timeInForce,
      };
      if (req.limitPrice !== undefined) body.limit_price = String(req.limitPrice);
      if (req.stopPrice !== undefined) body.stop_price = String(req.stopPrice);
      return mapOrder(await http<RawOrder>(base, "/v2/orders", { method: "POST", body }));
    },

    async cancelOrder(id: string): Promise<void> {
      await http<null>(base, `/v2/orders/${encodeURIComponent(id)}`, { method: "DELETE" });
    },

    async getClock(): Promise<MarketClock> {
      const c = await http<{ is_open: boolean; timestamp: string; next_open: string; next_close: string }>(base, "/v2/clock");
      return { isOpen: c.is_open, now: iso(c.timestamp), nextOpen: iso(c.next_open), nextClose: iso(c.next_close) };
    },

    async getCalendar(start: string, end: string): Promise<CalendarDay[]> {
      const rows = await http<Array<{ date: string; open: string; close: string }>>(base, "/v2/calendar", { query: { start, end } });
      return rows.map((d) => ({
        date: d.date,
        open: etWallTimeToUtc(d.date, d.open).toISOString(),
        close: etWallTimeToUtc(d.date, d.close).toISOString(),
      }));
    },

    async getAssets(): Promise<Asset[]> {
      const rows = await http<Array<{ symbol: string; name?: string; tradable: boolean; status: string; exchange: string }>>(base, "/v2/assets", {
        query: { status: "active", asset_class: "us_equity" },
      });
      return rows.map((a) => ({ symbol: a.symbol, name: a.name ?? "", tradable: a.tradable, status: a.status, exchange: a.exchange }));
    },
  };
}
