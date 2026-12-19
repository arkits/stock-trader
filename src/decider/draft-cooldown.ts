import { z } from "zod";
import type { Db } from "../db";
import { getSetting, setSetting } from "../db/settings";
import type { Candidate, RunContext } from "./types";

const KEY = "draft_passes_v1";
const HOUR = 60 * 60_000;
const Pass = z.object({
  at: z.number(), session: z.string(), regime: z.string(), news: z.string(), breakout: z.boolean(),
  price: z.number().positive(), volume: z.number().positive(), slots: z.number(), callId: z.number(),
});
type Pass = z.infer<typeof Pass>;
export type DraftCooldown = "off" | "observe" | "enforce";

function read(db: Db): Map<string, Pass> {
  try {
    return new Map(z.array(z.tuple([z.string(), Pass])).parse(JSON.parse(getSetting(db, KEY) ?? "[]")));
  } catch {
    return new Map(); // A damaged cache should never suppress a call.
  }
}

/** Keep just the last retained pass per symbol across runs, including restarts. */
export function draftCooldown(
  db: Db, ctx: Pick<RunContext, "now" | "session" | "slot" | "market"> & {
    portfolio: Pick<RunContext["portfolio"], "openPositions" | "maxOpenPositions">;
  }, saleProposed: boolean, mode: DraftCooldown,
) {
  const at = ctx.now.getTime();
  const session = ctx.session?.date;
  const { openPositions, maxOpenPositions: slots } = ctx.portfolio;
  const eligible = mode !== "off" && session && ctx.slot.kind === "tick" && ctx.slot.canTrade && !ctx.slot.isLastTick &&
    openPositions >= slots && !saleProposed && Number.isFinite(ctx.market.spyVsSma50Pct) && Number.isFinite(ctx.market.spyVsSma200Pct);
  const passes = eligible ? read(db) : new Map<string, Pass>();
  for (const [symbol, p] of passes) {
    if (p.session !== session || p.slots !== slots || p.regime !== ctx.market.regime || at <= p.at || at - p.at >= HOUR) passes.delete(symbol);
  }
  return {
    check({ symbol, snapshot, news }: Pick<Candidate, "symbol" | "snapshot"> & { news: { id: number }[] }) {
      const price = snapshot.price.last;
      const volume = snapshot.volume.relative;
      const level = snapshot.vsOpeningRangeHighPct;
      const previous = passes.get(symbol);
      passes.delete(symbol);
      if (!eligible || !session || !(Date.parse(snapshot.asOf) >= at) || !price || !volume || price <= 0 || volume <= 0 || level === null ||
          ![price, volume, level].every(Number.isFinite)) return null;
      const current = {
        at, session, slots, price, volume, regime: ctx.market.regime, breakout: level > 0,
        news: news.map((n) => n.id).sort((a, b) => a - b).join(","),
      };
      const match = previous && previous.news === current.news && previous.breakout === current.breakout &&
        price > previous.price * 0.995 && price < previous.price * 1.005 &&
        volume > previous.volume * 0.8 && volume < previous.volume * 1.2 ? previous : null;
      if (match) passes.set(symbol, match);
      return {
        match: match && { ageMs: at - match.at, previousCallId: match.callId },
        record(decision: "pass" | "thesis" | "error", callId: number) {
          if (decision !== "pass") passes.delete(symbol);
          else if (!match) passes.set(symbol, { ...current, callId });
        },
      };
    },
    save() {
      if (passes.size || getSetting(db, KEY) !== null) setSetting(db, KEY, JSON.stringify([...passes]));
    },
  };
}
