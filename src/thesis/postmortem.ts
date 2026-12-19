import { and, asc, desc, eq, gt, gte, isNotNull, lte } from "drizzle-orm";
import type { Db } from "../db";
import { equitySnapshots, orders } from "../db/schema";
import { type PostmortemResult, postmortemPrompt } from "../decider/prompts";
import { PostmortemSchema } from "../decider/schemas";
import { mapPool } from "../lib/pool";
import { type Llm, LlmError } from "../llm/types";
import type { EventLog, Now } from "../log/events";
import { closedWithoutLesson, insertLesson, lastReviews } from "./store";
import type { Thesis } from "./types";

const DAY_MS = 86_400_000;
/** A return inside ±0.5% is neither a win nor a loss. */
const FLAT_BAND_PCT = 0.5;
/**
 * Entries and exits happen in market hours, when a run records SPY every few minutes. A snapshot further away than this
 * means runs were missing around that time, and comparing against it would misstate what SPY did over the holding period.
 */
const MAX_SNAPSHOT_GAP_MS = 2 * 3_600_000;
const REVIEWS_IN_PROMPT = 12;
const CONCURRENCY = 4;

const round = (n: number, places = 4): number => Math.round(n * 10 ** places) / 10 ** places;

/** SPY price from the equity snapshot nearest `iso`, or null when none is close enough. */
function spyNear(db: Db, iso: string): number | null {
  const priced = isNotNull(equitySnapshots.spyPrice);
  const before = db.select().from(equitySnapshots).where(and(priced, lte(equitySnapshots.ts, iso))).orderBy(desc(equitySnapshots.ts)).limit(1).get();
  const after = db.select().from(equitySnapshots).where(and(priced, gte(equitySnapshots.ts, iso))).orderBy(asc(equitySnapshots.ts)).limit(1).get();
  const at = new Date(iso).getTime();
  const gap = (row: typeof before) => (row ? Math.abs(new Date(row.ts).getTime() - at) : Number.POSITIVE_INFINITY);
  const nearest = gap(before) <= gap(after) ? before : after;
  return nearest && gap(nearest) <= MAX_SNAPSHOT_GAP_MS ? nearest.spyPrice : null;
}

function fillsFor(db: Db, id: number) {
  return db.select({
    role: orders.role, side: orders.side, qty: orders.filledQty, price: orders.filledAvgPrice, at: orders.filledAt,
  }).from(orders).where(and(eq(orders.thesisId, id), gt(orders.filledQty, 0))).orderBy(asc(orders.id)).all();
}

/** The measured result of a closed thesis. The model explains it; it never computes it. */
export function measure(db: Db, thesis: Thesis, fills = fillsFor(db, thesis.id)): PostmortemResult {
  if (thesis.entryPrice === null || thesis.enteredAt === null) {
    return { outcome: "not_entered", returnPct: null, vsSpyPct: null, holdingDays: null };
  }
  const closedAt = thesis.closedAt ?? thesis.enteredAt;
  const holdingDays = round((new Date(closedAt).getTime() - new Date(thesis.enteredAt).getTime()) / DAY_MS, 2);
  // A position closed outside the bot has no exit price on record, so its return is unknown.
  if (thesis.exitPrice === null || thesis.entryPrice <= 0) return { outcome: "unknown", returnPct: null, vsSpyPct: null, holdingDays };

  // Gross return on all dollars deployed, including adds, trims and partially filled orders.
  // Preserve the entry/exit calculation for legacy theses without any order records.
  let cost = 0;
  let proceeds = 0;
  let balance = 0;
  for (const fill of fills) {
    if (fill.price === null || fill.price <= 0) return { outcome: "unknown", returnPct: null, vsSpyPct: null, holdingDays };
    if (fill.side === "buy") {
      balance += fill.qty;
      cost += fill.qty * fill.price;
    } else {
      balance -= fill.qty;
      proceeds += fill.qty * fill.price;
    }
  }
  if (balance !== 0) return { outcome: "unknown", returnPct: null, vsSpyPct: null, holdingDays };
  const returnPct = round(((cost ? proceeds / cost : thesis.exitPrice / thesis.entryPrice) - 1) * 100);
  const spyIn = spyNear(db, thesis.enteredAt);
  const spyOut = spyNear(db, closedAt);
  const vsSpyPct = spyIn !== null && spyOut !== null && spyIn > 0 ? round(returnPct - (spyOut / spyIn - 1) * 100) : null;
  const outcome = returnPct > FLAT_BAND_PCT ? "win" : returnPct < -FLAT_BAND_PCT ? "loss" : "flat";
  return { outcome, returnPct, vsSpyPct, holdingDays };
}

/**
 * Writes a lesson for every thesis closed at or after `sinceIso` that has none. Returns how many were written.
 * A failed model call writes nothing, so the thesis is picked up again by the next post-close run.
 */
export async function writePostmortems(deps: { db: Db; llm: Llm; log: EventLog; now: Now }, runId: number, sinceIso: string): Promise<number> {
  const { db, llm, log } = deps;
  const written = await mapPool(closedWithoutLesson(db, sinceIso), CONCURRENCY, async (thesis) => {
    const { symbol, id: thesisId } = thesis;
    const fills = fillsFor(db, thesis.id);
    const result = measure(db, thesis, fills);
    const prompt = postmortemPrompt({
      now: deps.now(), thesis, fills, versions: thesis.currentVersion, reviews: lastReviews(db, thesisId, REVIEWS_IN_PROMPT), result,
    });
    let answer;
    try {
      answer = await llm.generate({ tier: "strong", purpose: "postmortem", ...prompt, schema: PostmortemSchema, symbol, thesisId }, runId);
    } catch (err) {
      if (!(err instanceof LlmError)) throw err;
      log.emit({ type: "postmortem.failed", level: "warn", symbol, thesisId, message: `${err.kind}: ${err.message}` });
      return false;
    }
    insertLesson(db, { thesisId, symbol, createdAt: deps.now().toISOString(), ...result, ...answer.data });
    log.emit({
      type: "thesis.postmortem", symbol, thesisId, message: `${result.outcome}: ${answer.data.lesson}`,
      data: { ...result, closeReason: thesis.closeReason, llmCallId: answer.callId },
    });
    return true;
  });
  return written.filter(Boolean).length;
}
