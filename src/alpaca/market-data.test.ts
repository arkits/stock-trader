import { expect, test } from "bun:test";
import { createMarketDataClient } from "./market-data";

const cfg = { keyId: "KID", secretKey: "SEC", baseUrl: "https://paper-api.alpaca.markets" };
const now = () => new Date("2026-12-08T16:00:00.000Z");
const bar = (t: string, c: number) => ({ t, o: c, h: c, l: c, c, v: 1000 });

function stub(handler: (url: URL) => unknown) {
  const calls: URL[] = [];
  const fetchFn = (async (input: string) => {
    const url = new URL(input);
    calls.push(url);
    return new Response(JSON.stringify(handler(url)), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

test("daily bars use feed=sip, 1Day and an end 16 minutes before now, and return the last N oldest first", async () => {
  const { calls, fetchFn } = stub(() => ({
    bars: { SPY: [bar("2026-12-03T05:00:00Z", 1), bar("2026-12-04T05:00:00Z", 2), bar("2026-12-07T05:00:00Z", 3)] },
    next_page_token: null,
  }));
  const out = await createMarketDataClient(cfg, fetchFn, now).getDailyBars(["SPY"], 2);
  const q = calls[0]!.searchParams;
  expect(calls[0]!.origin + calls[0]!.pathname).toBe("https://data.alpaca.markets/v2/stocks/bars");
  expect(q.get("feed")).toBe("sip");
  expect(q.get("timeframe")).toBe("1Day");
  expect(q.get("end")).toBe("2026-12-08T15:44:00.000Z");
  expect(q.get("sort")).toBe("asc");
  expect(q.get("symbols")).toBe("SPY");
  expect(new Date(q.get("start")!).getTime()).toBeLessThan(new Date("2026-12-03T00:00:00Z").getTime());
  expect(out.SPY!.map((b) => b.c)).toEqual([2, 3]);
});

test("intraday bars use 15Min and feed=iex with a start", async () => {
  const { calls, fetchFn } = stub(() => ({ bars: { SPY: [bar("a", 1), bar("b", 2), bar("c", 3)] }, next_page_token: null }));
  const out = await createMarketDataClient(cfg, fetchFn, now).getIntradayBars(["SPY"], 2);
  expect(calls[0]!.searchParams.get("timeframe")).toBe("15Min");
  expect(calls[0]!.searchParams.get("feed")).toBe("iex");
  expect(calls[0]!.searchParams.get("start")).not.toBeNull();
  expect(out.SPY!.map((b) => b.c)).toEqual([2, 3]);
});

test("latest trades and quotes use feed=iex and map prices", async () => {
  const { calls, fetchFn } = stub((url) =>
    url.pathname.endsWith("/trades/latest")
      ? { trades: { SPY: { p: 600.5 } } }
      : { quotes: { SPY: { bp: 600.4, ap: 600.6 } } }
  );
  const md = createMarketDataClient(cfg, fetchFn, now);
  expect(await md.getLatestTrades(["SPY"])).toEqual({ SPY: 600.5 });
  expect(await md.getLatestQuotes(["SPY"])).toEqual({ SPY: { bid: 600.4, ask: 600.6 } });
  expect(calls.every((u) => u.searchParams.get("feed") === "iex")).toBe(true);
});

test("price evidence carries the trade and quote with their times; a missing one is null", async () => {
  const { calls, fetchFn } = stub((url) =>
    url.pathname.endsWith("/trades/latest") ? { trades: { SPY: { p: 600.5, t: "T1" } } } : { quotes: { SPY: { bp: 600.4, ap: 600.6, t: "T2" } } }
  );
  const md = createMarketDataClient(cfg, fetchFn, now);
  expect(await md.getPriceEvidence("SPY")).toEqual({ trade: { price: 600.5, at: "T1" }, quote: { bid: 600.4, ask: 600.6, at: "T2" } });
  expect(calls.every((u) => u.searchParams.get("feed") === "iex")).toBe(true);
  expect(await md.getPriceEvidence("ABC")).toEqual({ trade: null, quote: null });
});

test("follows next_page_token and merges pages", async () => {
  const { calls, fetchFn } = stub((url) =>
    url.searchParams.get("page_token")
      ? { bars: { SPY: [bar("b", 2)] }, next_page_token: null }
      : { bars: { SPY: [bar("a", 1)] }, next_page_token: "T" }
  );
  const out = await createMarketDataClient(cfg, fetchFn, now).getDailyBars(["SPY"], 5);
  expect(calls.length).toBe(2);
  expect(calls[1]!.searchParams.get("page_token")).toBe("T");
  expect(out.SPY!.map((b) => b.c)).toEqual([1, 2]);
});

test("symbols are requested in chunks of 100", async () => {
  const { calls, fetchFn } = stub(() => ({ trades: {} }));
  const symbols = Array.from({ length: 250 }, (_, i) => `S${i}`);
  await createMarketDataClient(cfg, fetchFn, now).getLatestTrades(symbols);
  expect(calls.map((u) => u.searchParams.get("symbols")!.split(",").length)).toEqual([100, 100, 50]);
});

test("no symbols means no request", async () => {
  const { calls, fetchFn } = stub(() => ({}));
  expect(await createMarketDataClient(cfg, fetchFn, now).getDailyBars([], 5)).toEqual({});
  expect(calls.length).toBe(0);
});
