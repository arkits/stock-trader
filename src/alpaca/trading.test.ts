import { expect, test } from "bun:test";
import { createTradingClient } from "./trading";
import { AlpacaError } from "./types";

const cfg = { keyId: "KID", secretKey: "SEC", baseUrl: "https://paper-api.alpaca.markets" };

function stub(handler: (url: URL, init: RequestInit) => { status?: number; body?: unknown }) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const fetchFn = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    calls.push({ url, init });
    const { status = 200, body } = handler(url, init);
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const rawOrder = {
  id: "abc", client_order_id: "r1-t2-entry", symbol: "NVDA", side: "buy", type: "limit", qty: "10", limit_price: "100.2",
  stop_price: null, status: "filled", filled_qty: "10", filled_avg_price: "100.1", submitted_at: "2026-12-08T15:00:01Z",
  filled_at: "2026-12-08T15:00:02Z",
};

test("auth headers and base URL", async () => {
  const { calls, fetchFn } = stub(() => ({ body: { equity: "1", last_equity: "1", cash: "1", trading_blocked: false } }));
  await createTradingClient(cfg, fetchFn).getAccount();
  expect(calls[0]!.url.href).toBe("https://paper-api.alpaca.markets/v2/account");
  const h = calls[0]!.init.headers as Record<string, string>;
  expect(h["APCA-API-KEY-ID"]).toBe("KID");
  expect(h["APCA-API-SECRET-KEY"]).toBe("SEC");
});

test("getAccount maps strings to numbers", async () => {
  const { fetchFn } = stub(() => ({ body: { equity: "100323.33", last_equity: "100290.02", cash: "98072.7", trading_blocked: false } }));
  expect(await createTradingClient(cfg, fetchFn).getAccount()).toEqual({
    equity: 100323.33, lastEquity: 100290.02, cash: 98072.7, tradingBlocked: false,
  });
});

test("getPositions maps fields", async () => {
  const { fetchFn } = stub(() => ({
    body: [{ symbol: "AAPL", qty: "2", avg_entry_price: "264.435", market_value: "696.2", current_price: "348.1", unrealized_plpc: "0.31639" }],
  }));
  expect(await createTradingClient(cfg, fetchFn).getPositions()).toEqual([
    { symbol: "AAPL", qty: 2, avgEntryPrice: 264.435, marketValue: 696.2, currentPrice: 348.1, unrealizedPlPct: 31.639 },
  ]);
});

test("getCalendar converts ET wall times to UTC instants", async () => {
  const { calls, fetchFn } = stub(() => ({ body: [{ date: "2026-12-08", open: "09:30", close: "16:00" }] }));
  const days = await createTradingClient(cfg, fetchFn).getCalendar("2026-12-08", "2026-12-08");
  expect(calls[0]!.url.searchParams.get("start")).toBe("2026-12-08");
  expect(calls[0]!.url.searchParams.get("end")).toBe("2026-12-08");
  expect(days).toEqual([{ date: "2026-12-08", open: "2026-12-08T14:30:00.000Z", close: "2026-12-08T21:00:00.000Z" }]);
});

test("getClock maps fields to UTC ISO", async () => {
  const { fetchFn } = stub(() => ({
    body: { is_open: false, timestamp: "2026-12-08T02:37:15.46-05:00", next_open: "2026-12-08T09:30:00-05:00", next_close: "2026-12-08T16:00:00-05:00" },
  }));
  expect(await createTradingClient(cfg, fetchFn).getClock()).toEqual({
    isOpen: false, now: "2026-12-08T07:37:15.460Z", nextOpen: "2026-12-08T14:30:00.000Z", nextClose: "2026-12-08T21:00:00.000Z",
  });
});

test("submitOrder sends strings and maps the response", async () => {
  const { calls, fetchFn } = stub(() => ({ body: rawOrder }));
  const order = await createTradingClient(cfg, fetchFn).submitOrder({
    clientOrderId: "r1-t2-entry", symbol: "NVDA", side: "buy", type: "limit", qty: 10, limitPrice: 100.2, timeInForce: "day",
  });
  expect(calls[0]!.init.method).toBe("POST");
  expect(calls[0]!.url.pathname).toBe("/v2/orders");
  expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
    client_order_id: "r1-t2-entry", symbol: "NVDA", side: "buy", type: "limit", qty: "10", limit_price: "100.2", time_in_force: "day",
  });
  expect(order).toEqual({
    id: "abc", clientOrderId: "r1-t2-entry", symbol: "NVDA", side: "buy", type: "limit", qty: 10, limitPrice: 100.2,
    stopPrice: null, status: "filled", filledQty: 10, filledAvgPrice: 100.1, submittedAt: "2026-12-08T15:00:01.000Z",
    filledAt: "2026-12-08T15:00:02.000Z",
  });
});

test("a stop order sends stop_price and gtc", async () => {
  const { calls, fetchFn } = stub(() => ({ body: { ...rawOrder, type: "stop", stop_price: "96", limit_price: null } }));
  await createTradingClient(cfg, fetchFn).submitOrder({
    clientOrderId: "c", symbol: "NVDA", side: "sell", type: "stop", qty: 10, stopPrice: 96, timeInForce: "gtc",
  });
  expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({ type: "stop", stop_price: "96", time_in_force: "gtc" });
});

test("getOrderByClientId returns null on 404", async () => {
  const { calls, fetchFn } = stub(() => ({ status: 404, body: { message: "order not found" } }));
  expect(await createTradingClient(cfg, fetchFn).getOrderByClientId("nope")).toBeNull();
  expect(calls[0]!.url.pathname).toBe("/v2/orders:by_client_order_id");
  expect(calls[0]!.url.searchParams.get("client_order_id")).toBe("nope");
});

test("getOpenOrders requests status=open; cancelOrder sends DELETE", async () => {
  const { calls, fetchFn } = stub((url, init) => (init.method === "DELETE" ? { status: 204 } : { body: [rawOrder] }));
  const client = createTradingClient(cfg, fetchFn);
  expect((await client.getOpenOrders()).length).toBe(1);
  expect(calls[0]!.url.searchParams.get("status")).toBe("open");
  await client.cancelOrder("abc");
  expect(calls[1]!.init.method).toBe("DELETE");
  expect(calls[1]!.url.pathname).toBe("/v2/orders/abc");
});

test("getAssets requests active US equities", async () => {
  const { calls, fetchFn } = stub(() => ({ body: [{ symbol: "AAPL", name: "Apple Inc. Common Stock", tradable: true, status: "active", exchange: "NASDAQ" }] }));
  expect(await createTradingClient(cfg, fetchFn).getAssets()).toEqual([
    { symbol: "AAPL", name: "Apple Inc. Common Stock", tradable: true, status: "active", exchange: "NASDAQ" },
  ]);
  expect(calls[0]!.url.searchParams.get("status")).toBe("active");
  expect(calls[0]!.url.searchParams.get("asset_class")).toBe("us_equity");
});

test("non-2xx throws AlpacaError with status", async () => {
  const { fetchFn } = stub(() => ({ status: 500, body: { message: "boom" } }));
  const err = await createTradingClient(cfg, fetchFn).getAccount().catch((e) => e);
  expect(err).toBeInstanceOf(AlpacaError);
  expect(err.status).toBe(500);
});
