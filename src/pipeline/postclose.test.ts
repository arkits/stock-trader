import { expect, test } from "bun:test";
import { openDb } from "../db";
import { orders } from "../db/schema";
import { setSetting } from "../db/settings";
import { createEventLog } from "../log/events";
import { eventsOf } from "../testing";
import { dailySummary } from "./postclose";

const now = new Date("2026-12-08T21:10:00.000Z");
const sessionOpenIso = "2026-12-08T14:30:00.000Z";

function setup() {
  const db = openDb(":memory:");
  const sent: Array<{ title: string; message: string }> = [];
  const deps = {
    db, now: () => now, log: createEventLog(db, 9, { now: () => now }),
    alerts: { send: async (title: string, message: string) => void sent.push({ title, message }) },
  };
  const order = (n: number, over: Partial<typeof orders.$inferInsert>) =>
    db.insert(orders).values({
      clientOrderId: `c${n}`, thesisId: 1, runId: 1, symbol: "XYZ", side: "buy", role: "entry", type: "limit", qty: 50, status: "filled",
      submittedAt: "2026-12-08T15:00:00.000Z", filledAt: "2026-12-08T15:00:01.000Z", filledQty: 50, filledAvgPrice: 100, ...over,
    }).run();
  return { db, deps, sent, order };
}

const account = { equity: 100_500, lastEquity: 100_000, cash: 90_000, tradingBlocked: false };
const positions = [
  { symbol: "XYZ", qty: 50, avgEntryPrice: 100, marketValue: 5150, currentPrice: 103, unrealizedPlPct: 3 },
  { symbol: "NET", qty: 0.14, avgEntryPrice: 100, marketValue: 28, currentPrice: 199, unrealizedPlPct: 99 },
];

test("dailySummary sends one alert naming trades, positions, day return and return vs SPY", async () => {
  const s = setup();
  setSetting(s.db, "benchmark_start", "2026-12-01T15:00:00.000Z");
  setSetting(s.db, "benchmark_spy_price", "600");
  setSetting(s.db, "benchmark_equity", "100000");
  s.order(1, {});
  s.order(2, { symbol: "ABC", side: "sell", role: "exit", type: "market", qty: 10, filledQty: 10, filledAvgPrice: 42.5 });
  s.order(3, { role: "stop", side: "sell", type: "stop", status: "accepted", filledQty: 0, filledAt: null, filledAvgPrice: null });
  s.order(4, { symbol: "OLD", submittedAt: "2026-12-07T15:00:00.000Z", filledAt: "2026-12-07T15:00:01.000Z" });
  await dailySummary(s.deps, { account, positions, sessionOpenIso, spyPrice: 606 });
  expect(s.sent.length).toBe(1);
  expect(s.sent[0]!.title).toBe("Daily summary: +0.50%");
  expect(s.sent[0]!.message).toBe(
    [
      "Equity $100,500.00, +0.50% on the day.",
      "Since 2026-12-01: bot +0.50%, SPY +1.00%.",
      "Trades: bought 50 XYZ @ 100.00 (entry); sold 10 ABC @ 42.50 (exit).",
      "Positions: XYZ 50 (+3.00%).",
    ].join("\n")
  );
  expect(eventsOf(s.db).map((e) => e.type)).toEqual(["summary.daily"]);
  expect(eventsOf(s.db)[0]!.data).toMatchObject({ dayPct: 0.5, botPct: 0.5, spyPct: 1, trades: 2, positions: 1 });
});

test("a quiet day with no benchmark yet still reads cleanly", async () => {
  const s = setup();
  await dailySummary(s.deps, { account: { ...account, equity: 99_000 }, positions: [], sessionOpenIso, spyPrice: null });
  expect(s.sent[0]).toEqual({
    title: "Daily summary: -1.00%",
    message: ["Equity $99,000.00, -1.00% on the day.", "No trades today.", "No open positions."].join("\n"),
  });
});

test("model calls that failed during the day are counted in the summary", async () => {
  const s = setup();
  const at = (iso: string) => createEventLog(s.db, 3, { now: () => new Date(iso) });
  at("2026-12-07T20:00:00.000Z").emit({ type: "thesis.review_failed", level: "warn", message: "yesterday" });
  at("2026-12-08T14:00:00.000Z").emit({ type: "triage.failed", level: "warn", message: "pre-market" });
  at("2026-12-08T18:00:00.000Z").emit({ type: "thesis.review_failed", level: "warn", message: "midday" });
  at("2026-12-08T18:00:00.000Z").emit({ type: "thesis.reviewed", message: "fine" });
  await dailySummary(s.deps, { account, positions: [], sessionOpenIso, spyPrice: null });
  expect(s.sent[0]!.message.split("\n")).toEqual([
    "Equity $100,500.00, +0.50% on the day.", "No trades today.", "No open positions.", "Model calls failed 2 times today.",
  ]);
  expect(eventsOf(s.db).find((e) => e.type === "summary.daily")!.data).toMatchObject({ llmFailures: 2 });
});
