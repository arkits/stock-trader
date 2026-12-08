import { TRPCError } from "@trpc/server";
import { asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { lessons, news, orders, thesisReviews, thesisVersions } from "../../db/schema";
import { getThesis, listTheses } from "../../thesis/store";
import { publicProcedure, router } from "../trpc";

export const thesesRouter = router({
  list: publicProcedure
    .input(z.object({ status: z.enum(["watching", "active", "closed"]).optional() }))
    .query(({ ctx, input }) => listTheses(ctx.deps.db, input.status)),

  /** Everything behind one thesis: how it changed, every review, the news it cites, its orders and its post-mortem. */
  get: publicProcedure.input(z.object({ id: z.number().int() })).query(({ ctx, input }) => {
    const { db } = ctx.deps;
    const thesis = getThesis(db, input.id);
    if (!thesis) throw new TRPCError({ code: "NOT_FOUND", message: `no thesis ${input.id}` });

    const versions = db.select().from(thesisVersions).where(eq(thesisVersions.thesisId, thesis.id)).orderBy(asc(thesisVersions.version)).all();
    const reviews = db.select().from(thesisReviews).where(eq(thesisReviews.thesisId, thesis.id)).orderBy(desc(thesisReviews.id)).all();
    const newsIds = [...new Set(versions.flatMap((v) => v.newsIds))];
    return {
      thesis,
      versions,
      reviews,
      news: newsIds.length ? db.select().from(news).where(inArray(news.id, newsIds)).orderBy(asc(news.createdAt), asc(news.id)).all() : [],
      orders: db.select().from(orders).where(eq(orders.thesisId, thesis.id)).orderBy(asc(orders.id)).all(),
      lesson: db.select().from(lessons).where(eq(lessons.thesisId, thesis.id)).orderBy(desc(lessons.id)).limit(1).get() ?? null,
    };
  }),
});
