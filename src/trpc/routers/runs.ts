import { TRPCError } from "@trpc/server";
import { asc, desc, eq, lt } from "drizzle-orm";
import { z } from "zod";
import { events, llmCalls, runs } from "../../db/schema";
import { publicProcedure, router } from "../trpc";

export const pageInput = { limit: z.number().int().min(1).max(500).default(50), cursor: z.number().int().optional() };

/** Splits one over-fetched row off a page: its presence means there is another page, starting below the last id kept. */
export function page<T extends { id: number }>(rows: T[], limit: number): { items: T[]; nextCursor: number | null } {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? items[items.length - 1]!.id : null };
}

export const runsRouter = router({
  /** Newest first. Pass the returned `nextCursor` back as `cursor` for the next page. */
  list: publicProcedure.input(z.object(pageInput)).query(({ ctx, input }) => {
    const rows = ctx.deps.db
      .select()
      .from(runs)
      .where(input.cursor === undefined ? undefined : lt(runs.id, input.cursor))
      .orderBy(desc(runs.id))
      .limit(input.limit + 1)
      .all();
    return page(rows, input.limit);
  }),

  /** One run with its event timeline and a light list of its model calls; `log.llmCall` has the full prompts. */
  get: publicProcedure.input(z.object({ id: z.number().int() })).query(({ ctx, input }) => {
    const { db } = ctx.deps;
    const run = db.select().from(runs).where(eq(runs.id, input.id)).get();
    if (!run) throw new TRPCError({ code: "NOT_FOUND", message: `no run ${input.id}` });
    return {
      run,
      events: db.select().from(events).where(eq(events.runId, run.id)).orderBy(asc(events.seq), asc(events.id)).all(),
      llmCalls: db
        .select({
          id: llmCalls.id, ts: llmCalls.ts, purpose: llmCalls.purpose, tier: llmCalls.tier, model: llmCalls.model, symbol: llmCalls.symbol,
          thesisId: llmCalls.thesisId, ok: llmCalls.ok, latencyMs: llmCalls.latencyMs, costUsd: llmCalls.costUsd,
        })
        .from(llmCalls)
        .where(eq(llmCalls.runId, run.id))
        .orderBy(asc(llmCalls.id))
        .all(),
    };
  }),
});
