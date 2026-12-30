import { and, asc, desc, eq, gte, isNull, ne, sql } from "drizzle-orm";
import type { Db } from "../db";
import { lessons, theses, thesisReviews, thesisVersions } from "../db/schema";
import type { CloseReason, Lesson, ReviewRecord, Thesis, ThesisFields, ThesisStatus } from "./types";

type ThesisRow = typeof theses.$inferSelect;
type VersionRow = typeof thesisVersions.$inferSelect;

const toFields = (v: VersionRow): ThesisFields => ({
  catalyst: v.catalyst,
  newsIds: v.newsIds,
  rationale: v.rationale,
  horizon: v.horizon,
  reviewBy: v.reviewBy,
  entryMaxPrice: v.entryMaxPrice,
  targetPrice: v.targetPrice,
  stopPrice: v.stopPrice,
  invalidation: v.invalidation,
  confidence: v.confidence,
});

const toThesis = (t: ThesisRow, v: VersionRow): Thesis => ({
  id: t.id,
  symbol: t.symbol,
  status: t.status,
  createdAt: t.createdAt,
  closedAt: t.closedAt,
  closeReason: t.closeReason,
  currentVersion: t.currentVersion,
  catalystPrice: t.catalystPrice,
  entryPrice: t.entryPrice,
  entryStopPrice: t.entryStopPrice,
  enteredAt: t.enteredAt,
  qty: t.qty,
  adds: t.adds,
  exitPrice: t.exitPrice,
  current: toFields(v),
});

/** Theses joined to their current version. */
function select(db: Db, where?: ReturnType<typeof and>): Thesis[] {
  return db
    .select({ t: theses, v: thesisVersions })
    .from(theses)
    .innerJoin(thesisVersions, and(eq(thesisVersions.thesisId, theses.id), eq(thesisVersions.version, theses.currentVersion)))
    .where(where)
    .orderBy(asc(theses.id))
    .all()
    .map((r) => toThesis(r.t, r.v));
}

function mustGet(db: Db, id: number): Thesis {
  const thesis = getThesis(db, id);
  if (!thesis) throw new Error(`thesis ${id} not found`);
  return thesis;
}

/** Starts a thesis as `watching` with version 1. Throws when the symbol already has an open thesis. */
export function createThesis(
  db: Db,
  a: { symbol: string; fields: ThesisFields; runId: number; catalystPrice: number | null; now: Date }
): Thesis {
  const createdAt = a.now.toISOString();
  const id = db.transaction((tx) => {
    const row = tx
      .insert(theses)
      .values({
        symbol: a.symbol, status: "watching", direction: "long", createdAt, currentVersion: 1, catalystPrice: a.catalystPrice,
        qty: 0, adds: 0,
      })
      .returning({ id: theses.id })
      .get();
    tx.insert(thesisVersions).values({ thesisId: row.id, version: 1, createdAt, runId: a.runId, ...a.fields }).run();
    return row.id;
  });
  return mustGet(db, id);
}

/**
 * Writes a new version with `patch` applied; earlier versions are never edited.
 * On an active thesis a raised stop cannot be lowered: it is clamped and reported.
 */
export function reviseThesis(
  db: Db,
  thesisId: number,
  patch: Partial<ThesisFields>,
  runId: number,
  now: Date
): { thesis: Thesis; stopClamped: boolean } {
  const thesis = mustGet(db, thesisId);
  if (thesis.status === "closed") throw new Error(`thesis ${thesisId} is closed and cannot be revised`);

  const next: ThesisFields = { ...thesis.current };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined && value !== null) (next as Record<string, unknown>)[key] = value;
  }
  let stopClamped = false;
  const floor = Math.max(thesis.current.stopPrice, thesis.entryStopPrice ?? 0);
  if (thesis.status === "active" && next.stopPrice < floor) {
    next.stopPrice = floor;
    stopClamped = true;
  }

  const version = thesis.currentVersion + 1;
  db.transaction((tx) => {
    tx.insert(thesisVersions).values({ thesisId, version, createdAt: now.toISOString(), runId, ...next }).run();
    tx.update(theses).set({ currentVersion: version }).where(eq(theses.id, thesisId)).run();
  });
  return { thesis: mustGet(db, thesisId), stopClamped };
}

export function recordReview(db: Db, r: ReviewRecord, now: Date): number {
  return db.insert(thesisReviews).values({ ...r, ts: now.toISOString() }).returning({ id: thesisReviews.id }).get().id;
}

/** The first fill: the thesis becomes active and its current stop becomes the floor for every later stop. */
export function markEntered(db: Db, thesisId: number, a: { price: number; qty: number; now: Date }): Thesis {
  const thesis = mustGet(db, thesisId);
  db.update(theses)
    .set({ status: "active", entryPrice: a.price, qty: a.qty, enteredAt: a.now.toISOString(), entryStopPrice: thesis.current.stopPrice })
    .where(eq(theses.id, thesisId))
    .run();
  return mustGet(db, thesisId);
}

export function setQty(db: Db, thesisId: number, qty: number, opts: { countAdd?: boolean } = {}): Thesis {
  db.update(theses)
    .set({ qty, ...(opts.countAdd ? { adds: sql`${theses.adds} + 1` } : {}) })
    .where(eq(theses.id, thesisId))
    .run();
  return mustGet(db, thesisId);
}

/** More shares of a held position: the entry price becomes the average over everything held. */
export function addShares(db: Db, thesisId: number, a: { qty: number; price: number; countAdd?: boolean }): Thesis {
  const thesis = mustGet(db, thesisId);
  const total = thesis.qty + a.qty;
  const entryPrice = thesis.entryPrice !== null && thesis.qty > 0 ? (thesis.entryPrice * thesis.qty + a.price * a.qty) / total : a.price;
  db.update(theses)
    .set({ qty: total, entryPrice, ...(a.countAdd ? { adds: sql`${theses.adds} + 1` } : {}) })
    .where(eq(theses.id, thesisId))
    .run();
  return mustGet(db, thesisId);
}

export function closeThesis(db: Db, thesisId: number, reason: CloseReason, a: { exitPrice: number | null; now: Date }): Thesis {
  db.update(theses)
    .set({ status: "closed", closeReason: reason, closedAt: a.now.toISOString(), exitPrice: a.exitPrice, qty: 0 })
    .where(eq(theses.id, thesisId))
    .run();
  return mustGet(db, thesisId);
}

export function getThesis(db: Db, id: number): Thesis | null {
  return select(db, and(eq(theses.id, id)))[0] ?? null;
}

export function getOpenThesisBySymbol(db: Db, symbol: string): Thesis | null {
  return select(db, and(eq(theses.symbol, symbol), ne(theses.status, "closed")))[0] ?? null;
}

export function listOpenTheses(db: Db): Thesis[] {
  return select(db, and(ne(theses.status, "closed")));
}

export function listTheses(db: Db, status?: ThesisStatus): Thesis[] {
  return select(db, status ? and(eq(theses.status, status)) : undefined);
}

/** Newest first. */
export function lastReviews(db: Db, thesisId: number, n: number): (ReviewRecord & { ts: string })[] {
  return db
    .select()
    .from(thesisReviews)
    .where(eq(thesisReviews.thesisId, thesisId))
    .orderBy(desc(thesisReviews.id))
    .limit(n)
    .all()
    .map(({ id: _id, ...review }) => review);
}

export function insertLesson(db: Db, l: Omit<Lesson, "id">): number {
  return db.insert(lessons).values(l).returning({ id: lessons.id }).get().id;
}

/** Lessons to feed back into prompts: all for this symbol, and the ten newest overall. Both newest first. */
export function lessonsFor(db: Db, symbol: string): { forSymbol: Lesson[]; recent: Lesson[] } {
  const forSymbol = db.select().from(lessons).where(eq(lessons.symbol, symbol)).orderBy(desc(lessons.id)).all();
  const recent = db.select().from(lessons).orderBy(desc(lessons.id)).limit(10).all();
  return { forSymbol, recent };
}

/** Theses closed at or after `sinceIso` that have not had a post-mortem yet. */
export function closedWithoutLesson(db: Db, sinceIso: string): Thesis[] {
  const pending = db
    .select({ id: theses.id })
    .from(theses)
    .leftJoin(lessons, eq(lessons.thesisId, theses.id))
    .where(and(eq(theses.status, "closed"), gte(theses.closedAt, sinceIso), isNull(lessons.id)))
    .orderBy(asc(theses.id))
    .all();
  return pending.map((p) => mustGet(db, p.id));
}

/** How many positions were sold to make room for a better idea at or after `sinceIso`. */
export function swapsSince(db: Db, sinceIso: string): number {
  return db.select({ id: theses.id }).from(theses).where(and(eq(theses.closeReason, "swapped"), gte(theses.closedAt, sinceIso))).all().length;
}
