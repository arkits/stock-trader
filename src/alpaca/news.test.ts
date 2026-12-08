import { expect, test } from "bun:test";
import { createNewsClient } from "./news";

const cfg = { keyId: "KID", secretKey: "SEC", baseUrl: "https://paper-api.alpaca.markets" };
const raw = (id: number) => ({
  id, created_at: `2026-12-08T15:00:${String(id).padStart(2, "0")}Z`, headline: `h${id}`, summary: `s${id}`,
  source: "benzinga", url: `https://x/${id}`, symbols: ["AAPL"], author: "a", content: "",
});

function stub(pages: Array<{ news: unknown[]; next_page_token: string | null }>) {
  const calls: URL[] = [];
  const fetchFn = (async (input: string) => {
    calls.push(new URL(input));
    return new Response(JSON.stringify(pages[calls.length - 1]), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

test("requests sort=asc from the cursor, paginates, stops at maxItems", async () => {
  const { calls, fetchFn } = stub([
    { news: [raw(1), raw(2)], next_page_token: "P2" },
    { news: [raw(3), raw(4)], next_page_token: "P3" },
    { news: [raw(5)], next_page_token: null },
  ]);
  const items = await createNewsClient(cfg, fetchFn).getNewsSince("2026-12-08T15:00:00.000Z", 3);
  expect(calls[0]!.origin + calls[0]!.pathname).toBe("https://data.alpaca.markets/v1beta1/news");
  expect(calls[0]!.searchParams.get("start")).toBe("2026-12-08T15:00:00.000Z");
  expect(calls[0]!.searchParams.get("sort")).toBe("asc");
  expect(calls[0]!.searchParams.get("limit")).toBe("50");
  expect(calls[1]!.searchParams.get("page_token")).toBe("P2");
  expect(calls.length).toBe(2);
  expect(items.map((i) => i.id)).toEqual([1, 2, 3]);
});

test("maps fields", async () => {
  const { fetchFn } = stub([{ news: [raw(7)], next_page_token: null }]);
  expect(await createNewsClient(cfg, fetchFn).getNewsSince("x", 10)).toEqual([
    { id: 7, createdAt: "2026-12-08T15:00:07.000Z", headline: "h7", summary: "s7", source: "benzinga", url: "https://x/7", symbols: ["AAPL"] },
  ]);
});
