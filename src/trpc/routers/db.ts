import { join } from "node:path";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { QueryError, readonlyQuery } from "../../db/readonly-query";
import { publicProcedure, router } from "../trpc";

export const dbRouter = router({
  /** One read-only SQL statement against the live database, for questions the other procedures do not answer. */
  query: publicProcedure
    .input(z.object({ sql: z.string().min(1).max(10_000), limit: z.number().int().min(1).max(1000).default(200) }))
    .query(async ({ ctx, input }) => {
      try {
        return await readonlyQuery(join(ctx.deps.config.dataDir, "trader.db"), input.sql, input.limit);
      } catch (err) {
        if (err instanceof QueryError) throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        throw err;
      }
    }),
});
