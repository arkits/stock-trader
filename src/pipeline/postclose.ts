import { and, asc, gt, gte } from "drizzle-orm";
import type { Alerts } from "../alerts";
import type { Account, Position } from "../alpaca/types";
import type { Db } from "../db";
import { orders } from "../db/schema";
import { getSetting } from "../db/settings";
import type { EventLog, Now } from "../log/events";

const signedPct = (n: number): string => `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
const usd = (n: number): string => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Bot and SPY return since the benchmark was set on the first run, or null before then. */
function sinceBenchmark(db: Db, equity: number, spyPrice: number | null): { start: string; botPct: number; spyPct: number } | null {
  const start = getSetting(db, "benchmark_start");
  const startSpy = Number(getSetting(db, "benchmark_spy_price"));
  const startEquity = Number(getSetting(db, "benchmark_equity"));
  if (start === null || spyPrice === null || !(startSpy > 0) || !(startEquity > 0)) return null;
  return { start, botPct: round2((equity / startEquity - 1) * 100), spyPct: round2((spyPrice / startSpy - 1) * 100) };
}

/**
 * One alert at the end of the day: equity and the day's return, the return against SPY since the bot started,
 * the orders that filled today and the positions held overnight.
 */
export async function dailySummary(
  deps: { db: Db; alerts: Alerts; log: EventLog; now: Now },
  a: { account: Account; positions: Position[]; sessionOpenIso: string; spyPrice: number | null }
): Promise<void> {
  const { db } = deps;
  const { account } = a;
  const dayPct = account.lastEquity > 0 ? round2((account.equity / account.lastEquity - 1) * 100) : 0;
  const benchmark = sinceBenchmark(db, account.equity, a.spyPrice);
  const fills = db
    .select()
    .from(orders)
    .where(and(gt(orders.filledQty, 0), gte(orders.filledAt, a.sessionOpenIso)))
    .orderBy(asc(orders.filledAt), asc(orders.id))
    .all();
  // Fractional leftovers the bot does not manage are left out.
  const held = a.positions.filter((p) => p.qty >= 1);

  const lines = [`Equity ${usd(account.equity)}, ${signedPct(dayPct)} on the day.`];
  if (benchmark) lines.push(`Since ${benchmark.start.slice(0, 10)}: bot ${signedPct(benchmark.botPct)}, SPY ${signedPct(benchmark.spyPct)}.`);
  lines.push(
    fills.length
      ? `Trades: ${fills.map((o) => `${o.side === "buy" ? "bought" : "sold"} ${o.filledQty} ${o.symbol} @ ${(o.filledAvgPrice ?? 0).toFixed(2)} (${o.role})`).join("; ")}.`
      : "No trades today."
  );
  lines.push(
    held.length ? `Positions: ${held.map((p) => `${p.symbol} ${p.qty} (${signedPct(p.unrealizedPlPct)})`).join(", ")}.` : "No open positions."
  );

  deps.log.emit({
    type: "summary.daily", message: lines.join(" "),
    data: {
      equity: account.equity, dayPct, botPct: benchmark?.botPct ?? null, spyPct: benchmark?.spyPct ?? null, trades: fills.length, positions: held.length,
    },
  });
  await deps.alerts.send(`Daily summary: ${signedPct(dayPct)}`, lines.join("\n"));
}
