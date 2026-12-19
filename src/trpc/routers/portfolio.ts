import { asc, gte } from "drizzle-orm";
import type { Account, Position } from "../../alpaca/types";
import { equitySnapshots } from "../../db/schema";
import { getSetting } from "../../db/settings";
import { listOpenTheses } from "../../thesis/store";
import { z } from "zod";
import { accountInput, accountOf } from "../account";
import { publicProcedure, router } from "../trpc";

const pctFrom = (value: number, start: number): number => Math.round((value / start - 1) * 1_000_000) / 10_000;

export const portfolioRouter = router({
  overview: publicProcedure.input(z.object(accountInput).optional()).query(async ({ ctx, input }) => {
    const { db, trading } = accountOf(ctx, input?.account);

    // Live from the broker. When it is down the chart below still comes from the database.
    let account: Account | null = null;
    let held: Position[] = [];
    let brokerError: string | null = null;
    try {
      [account, held] = await Promise.all([trading.getAccount(), trading.getPositions()]);
    } catch (err) {
      account = null;
      held = [];
      brokerError = err instanceof Error ? `${err.name}${"status" in err ? ` ${err.status}` : ""}: ${err.message}` : String(err);
    }
    const bySymbol = new Map(listOpenTheses(db).map((t) => [t.symbol, t]));
    const positions = held.map((p) => {
      const thesis = bySymbol.get(p.symbol);
      return {
        ...p,
        thesis: thesis
          ? { id: thesis.id, rationale: thesis.current.rationale, targetPrice: thesis.current.targetPrice, stopPrice: thesis.current.stopPrice }
          : null,
      };
    });

    // Both lines start at 0% on the bot's first run, so they show the bot against simply holding SPY.
    const benchmarkStart = getSetting(db, "benchmark_start");
    const startSpy = Number(getSetting(db, "benchmark_spy_price"));
    const startEquity = Number(getSetting(db, "benchmark_equity"));
    const series =
      benchmarkStart !== null && startSpy > 0 && startEquity > 0
        ? db
            .select()
            .from(equitySnapshots)
            .where(gte(equitySnapshots.ts, benchmarkStart))
            .orderBy(asc(equitySnapshots.ts), asc(equitySnapshots.id))
            .all()
            .map((s) => ({ ts: s.ts, botPct: pctFrom(s.equity, startEquity), spyPct: s.spyPrice === null ? null : pctFrom(s.spyPrice, startSpy) }))
        : [];

    return { account, positions, brokerError, benchmarkStart, series };
  }),
});
