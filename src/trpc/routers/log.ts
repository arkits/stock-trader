import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, gte, lt, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { events, llmCalls } from "../../db/schema";
import { accountInput, accountOf } from "../account";
import { publicProcedure, router } from "../trpc";
import { page, pageInput } from "./runs";

const range = { from: z.string().optional(), to: z.string().optional() };

export const logRouter = router({
  /** The audit log, newest first. Every filter is optional and they combine. `from` and `to` are UTC ISO times, inclusive. */
  events: publicProcedure
    .input(z.object({ ...accountInput, ...pageInput, ...range, type: z.string().optional(), symbol: z.string().optional(), level: z.enum(["info", "warn", "error"]).optional() }))
    .query(({ ctx, input }) => {
      const rows = accountOf(ctx, input.account).db
        .select()
        .from(events)
        .where(
          and(
            input.type ? eq(events.type, input.type) : undefined,
            input.symbol ? eq(events.symbol, input.symbol.trim().toUpperCase()) : undefined,
            input.level ? eq(events.level, input.level) : undefined,
            input.from ? gte(events.ts, input.from) : undefined,
            input.to ? lte(events.ts, input.to) : undefined,
            input.cursor === undefined ? undefined : lt(events.id, input.cursor)
          )
        )
        .orderBy(desc(events.id))
        .limit(input.limit + 1)
        .all();
      return page(rows, input.limit);
    }),

  /** Every event type seen so far, for the filter. */
  eventTypes: publicProcedure.query(({ ctx }) =>
    ctx.deps.db.selectDistinct({ type: events.type }).from(events).orderBy(asc(events.type)).all().map((r) => r.type)
  ),

  /** One model call in full: both prompts, the raw answer and what was parsed from it. */
  llmCall: publicProcedure.input(z.object({ id: z.number().int() })).query(({ ctx, input }) => {
    const row = ctx.deps.db.select().from(llmCalls).where(eq(llmCalls.id, input.id)).get();
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: `no model call ${input.id}` });
    return row;
  }),

  llmTotals: publicProcedure.input(z.object(range)).query(({ ctx, input }) =>
    ctx.deps.db
      .select({
        provider: llmCalls.provider,
        model: llmCalls.model,
        calls: sql<number>`count(*)`,
        failures: sql<number>`sum(case when ${llmCalls.ok} then 0 else 1 end)`,
        inputTokens: sql<number>`coalesce(sum(${llmCalls.inputTokens}), 0)`,
        outputTokens: sql<number>`coalesce(sum(${llmCalls.outputTokens}), 0)`,
        costUsd: sql<number>`round(coalesce(sum(${llmCalls.costUsd}), 0), 6)`,
      })
      .from(llmCalls)
      .where(and(input.from ? gte(llmCalls.ts, input.from) : undefined, input.to ? lte(llmCalls.ts, input.to) : undefined))
      .groupBy(llmCalls.provider, llmCalls.model)
      .orderBy(asc(llmCalls.provider), asc(llmCalls.model))
      .all()
  ),
});
