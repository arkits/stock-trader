import type { Db } from "../db";
import { mapPool } from "../lib/pool";
import { floorPrice } from "../lib/price";
import { type Llm, LlmError } from "../llm/types";
import type { EventLog } from "../log/events";
import { headlineCounts, newsForSymbolSince } from "../pipeline/news";
import { needsExit } from "../thesis/rules";
import { closeThesis, createThesis, getThesis, lastReviews, lessonsFor, listOpenTheses, recordReview, reviseThesis } from "../thesis/store";
import type { Thesis, ThesisFields } from "../thesis/types";
import { type DraftCooldown, draftCooldown } from "./draft-cooldown";
import { draftPrompt, reviewPrompt } from "./prompts";
import { DraftSchema, type Review, ReviewSchema } from "./schemas";
import type { Candidate, Decider, Holding, Intent, RunContext } from "./types";

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

/**
 * The highest entry price at which the target is still `minRewardRisk` times the distance to the stop, when the model's
 * entryMaxPrice is above it; otherwise null. The risk engine checks reward to risk at the price it buys at, so an entry
 * near an entryMaxPrice above this would be rejected. Capping it here keeps the thesis consistent with that rule.
 * Null too when no entry price could satisfy the rule (the target is not above the stop).
 */
export function cappedEntryMax(f: Pick<ThesisFields, "entryMaxPrice" | "targetPrice" | "stopPrice">, minRewardRisk: number): number | null {
  const ceiling = floorPrice((f.targetPrice + minRewardRisk * f.stopPrice) / (1 + minRewardRisk));
  if (!(ceiling > f.stopPrice) || f.entryMaxPrice <= ceiling) return null;
  return ceiling;
}

/** A symbol as the model wrote it, or null. Whether it is held and may be sold is checked when the order is placed. */
const symbolOf = (s: string | null): string | null => s?.trim().toUpperCase() || null;

/** What the account holds, for a prompt that may have to name the weakest of them. Read fresh, after any review. */
export function holdingsFor(db: Db, ctx: RunContext, selling: Set<string>): Holding[] {
  return listOpenTheses(db).flatMap((t) => {
    const position = ctx.positions.find((p) => p.symbol === t.symbol && p.qty >= 1);
    if (t.status !== "active" || !position) return [];
    const snap = ctx.snapshots[t.symbol];
    const last = snap?.price.last ?? position.currentPrice;
    const distance = (to: number) => (last ? (to / last - 1) * 100 : null);
    const tradingDaysHeld = t.enteredAt === null ? 0 : ctx.tradingDaysSince(t.enteredAt);
    const sellingNow = selling.has(t.symbol);
    return [{
      symbol: t.symbol, catalyst: t.current.catalyst, horizon: t.current.horizon, reviewBy: t.current.reviewBy, confidence: t.current.confidence,
      weightPct: ctx.portfolio.equity > 0 ? (position.marketValue / ctx.portfolio.equity) * 100 : 0,
      tradingDaysHeld, unrealizedPlPct: position.unrealizedPlPct,
      toTargetPct: distance(t.current.targetPrice), toStopPct: distance(t.current.stopPrice),
      ret5dPct: snap?.trend.ret5dPct ?? null, rsVsSpy20dPct: snap?.trend.rsVsSpy20dPct ?? null,
      sellingNow, swappable: !sellingNow && tradingDaysHeld >= ctx.swapMinHoldDays,
    }];
  });
}

/**
 * The revision fields worth applying. Nulls mean "unchanged". Values that cannot be right are left out and named:
 * a price that is not positive, a held stop too close to the current price, or new
 * exit conditions on a held position. Those are fixed at the entry, like the stop's floor, so a losing trade cannot be
 * given easier terms to stay open.
 */
function usableRevision(revision: Review["revision"], thesis: Thesis, last: number | null, minStopPct: number) {
  const patch: Partial<ThesisFields> = {};
  const ignored: string[] = [];
  if (!revision) return { patch, ignored };
  if (revision.rationale !== null) patch.rationale = revision.rationale;
  if (revision.horizon !== null) patch.horizon = revision.horizon;
  if (revision.reviewBy !== null) patch.reviewBy = revision.reviewBy;
  if (revision.invalidation !== null) {
    if (thesis.status === "active") ignored.push("invalidation is fixed once the position is held");
    else patch.invalidation = revision.invalidation;
  }
  if (revision.confidence !== null) patch.confidence = clamp01(revision.confidence);
  for (const key of ["entryMaxPrice", "targetPrice", "stopPrice"] as const) {
    const value = revision[key];
    if (value === null) continue;
    if (!(value > 0)) ignored.push(`${key} ${value} is not a positive price`);
    else if (key === "stopPrice" && thesis.status === "active" && (last === null || value > last * (1 - minStopPct / 100))) {
      ignored.push(`stopPrice ${value} cannot be verified at the required distance below ${last}`);
    } else patch[key] = value;
  }
  return { patch, ignored };
}

export function createPipelineDecider(deps: { db: Db; llm: Llm; log: EventLog; concurrency?: number; cooldown?: DraftCooldown }): Decider {
  const { db, llm, log } = deps;
  const mode = deps.cooldown ?? "observe";
  const concurrency = deps.concurrency ?? 4;

  /** Lowers `target.entryMaxPrice` in place when it breaks the reward-to-risk rule, and logs it. */
  function capEntry(ctx: RunContext, symbol: string, thesisId: number | null, fields: ThesisFields, target: Partial<ThesisFields>): void {
    const capped = cappedEntryMax(fields, ctx.portfolio.minRewardRisk);
    if (capped === null) return;
    target.entryMaxPrice = capped;
    log.emit({
      type: "thesis.entry_capped", symbol, thesisId: thesisId ?? undefined,
      message: `entryMaxPrice ${fields.entryMaxPrice} lowered to ${capped}: above it the target ${fields.targetPrice} is under ${ctx.portfolio.minRewardRisk}x the risk to the stop ${fields.stopPrice}`,
      data: { proposed: fields.entryMaxPrice, capped, targetPrice: fields.targetPrice, stopPrice: fields.stopPrice, minRewardRisk: ctx.portfolio.minRewardRisk },
    });
  }

  async function review(ctx: RunContext, original: Thesis, holdings: Holding[]): Promise<Intent[]> {
    let thesis = original;
    const { symbol, id: thesisId } = thesis;
    // A watched thesis written before the reward-to-risk rule (or under a looser setting) is brought in line first,
    // so the review sees, and an entry is checked against, the entry limit code will actually honour.
    if (thesis.status === "watching") {
      const patch: Partial<ThesisFields> = {};
      capEntry(ctx, symbol, thesisId, thesis.current, patch);
      if (patch.entryMaxPrice !== undefined) thesis = reviseThesis(db, thesisId, patch, ctx.runId, ctx.now).thesis;
    }
    const snapshot = ctx.snapshots[symbol] ?? null;
    const last = snapshot?.price.last ?? null;
    const reviews = lastReviews(db, thesisId, 5);
    const news = newsForSymbolSince(db, symbol, reviews[0]?.ts ?? thesis.createdAt);
    const move = snapshot?.price.sinceReviewPct ?? null;
    const quiet = reviews.length > 0 && news.length === 0 && move !== null && Math.abs(move) < 1;
    const tier = quiet ? "cheap" : "strong";

    const prompt = reviewPrompt({
      now: ctx.now, slot: ctx.slot, thesis, company: ctx.companyOf(symbol), tradingDaysOpen: ctx.tradingDaysSince(thesis.createdAt), reviews, news,
      counts: headlineCounts(db, symbol, ctx.now), snapshot, position: ctx.positions.find((p) => p.symbol === symbol) ?? null,
      market: ctx.market, portfolio: ctx.portfolio, holdings: thesis.status === "watching" ? holdings : null, lessons: lessonsFor(db, symbol),
    });

    let result: Awaited<ReturnType<typeof llm.generate<Review>>>;
    try {
      result = await llm.generate({ tier, purpose: "thesis.review", ...prompt, schema: ReviewSchema, symbol, thesisId }, ctx.runId);
    } catch (err) {
      if (!(err instanceof LlmError)) throw err;
      // No review means no action this run. A held position still has its stop at the broker.
      log.emit({ type: "thesis.review_failed", level: "warn", symbol, thesisId, message: `${err.kind}: ${err.message}`, data: { tier } });
      return [];
    }
    const r = result.data;

    let resultingVersion: number | null = null;
    if (r.verdict === "revise") {
      const { patch, ignored } = usableRevision(r.revision, thesis, last, ctx.portfolio.minStopPct);
      if (ignored.length) {
        log.emit({ type: "thesis.revision_ignored", level: "warn", symbol, thesisId, message: ignored.join("; "), data: { ignored } });
      }
      if (thesis.status === "watching" && Object.keys(patch).length > 0) capEntry(ctx, thesis.symbol, thesisId, { ...thesis.current, ...patch }, patch);
      if (Object.keys(patch).length > 0) {
        const revised = reviseThesis(db, thesisId, patch, ctx.runId, ctx.now);
        resultingVersion = revised.thesis.currentVersion;
        if (revised.stopClamped) {
          log.emit({
            type: "thesis.stop_clamped", level: "warn", symbol, thesisId,
            message: `stop ${patch.stopPrice} would lower the active stop; kept at ${revised.thesis.current.stopPrice}`,
            data: { proposed: patch.stopPrice, kept: revised.thesis.current.stopPrice },
          });
        }
      }
    }

    recordReview(db, {
      thesisId, runId: ctx.runId, versionReviewed: thesis.currentVersion, tier, price: last, verdict: r.verdict, action: r.action,
      trimFraction: r.trimFraction, whatChanged: r.whatChanged, reason: r.reason, confidence: clamp01(r.confidence), resultingVersion,
      llmCallId: result.callId,
    }, ctx.now);
    log.emit({
      type: "thesis.reviewed", symbol, thesisId, message: `${r.verdict}/${r.action}: ${r.reason}`,
      data: {
        verdict: r.verdict, action: r.action, trimFraction: r.trimFraction, tier, price: last, confidence: r.confidence,
        whatChanged: r.whatChanged, resultingVersion, llmCallId: result.callId, newHeadlines: news.length,
      },
    });

    const intent = (action: Intent["action"], extra: Partial<Intent> = {}): Intent[] => [
      { thesisId, symbol, action, trimFraction: null, reason: r.reason, source: "review", closeReason: null, ...extra },
    ];
    const invalid = (why: string): Intent[] => {
      log.emit({ type: "intent.invalid", level: "warn", symbol, thesisId, message: why, data: { action: r.action, status: thesis.status } });
      return [];
    };

    if (r.verdict === "retire") {
      if (thesis.status === "active") return intent("exit", { closeReason: "thesis_exit" });
      closeThesis(db, thesisId, "invalidated", { exitPrice: null, now: ctx.now });
      log.emit({ type: "thesis.closed", symbol, thesisId, message: `invalidated: ${r.reason}`, data: { closeReason: "invalidated" } });
      return [];
    }
    switch (r.action) {
      case "none":
        return [];
      case "enter":
        return thesis.status === "watching" ? intent("enter", { swapFor: symbolOf(r.swapFor) }) : invalid("enter proposed for a thesis that is already held");
      case "add":
        return thesis.status === "active" ? intent("add") : invalid("add proposed for a thesis that is not held");
      case "exit":
        return thesis.status === "active" ? intent("exit", { closeReason: "thesis_exit" }) : invalid("exit proposed for a thesis that is not held");
      case "trim": {
        if (thesis.status !== "active") return invalid("trim proposed for a thesis that is not held");
        const fraction = r.trimFraction;
        if (fraction === null || !(fraction > 0) || fraction > 1) return invalid(`trim needs a fraction between 0 and 1, got ${fraction}`);
        return intent("trim", { trimFraction: fraction });
      }
    }
  }

  async function draft(ctx: RunContext, candidate: Candidate, holdings: Holding[], cache: ReturnType<typeof draftCooldown>): Promise<Intent[]> {
    const { symbol } = candidate;
    const check = cache.check(candidate);
    if (check?.match && mode === "enforce") {
      log.emit({ type: "draft.skipped", symbol, message: "Recent pass with unchanged signals and no capacity", data: check.match });
      return [];
    }
    const prompt = draftPrompt({
      now: ctx.now, slot: ctx.slot, symbol, company: candidate.company, news: candidate.news, counts: headlineCounts(db, symbol, ctx.now),
      snapshot: candidate.snapshot, market: ctx.market, portfolio: ctx.portfolio, holdings, lessons: lessonsFor(db, symbol),
    });
    let result;
    try {
      result = await llm.generate({ tier: "strong", purpose: "thesis.draft", ...prompt, schema: DraftSchema, symbol }, ctx.runId);
    } catch (err) {
      if (!(err instanceof LlmError)) throw err;
      check?.record("error", 0);
      if (check?.match) log.emit({ type: "draft.would_skip", symbol, message: "Repeat draft failed", data: { ...check.match, decision: "error" } });
      log.emit({ type: "thesis.draft_failed", level: "warn", symbol, message: `${err.kind}: ${err.message}` });
      return [];
    }
    const d = result.data;
    check?.record(d.decision, result.callId);
    if (check?.match) {
      log.emit({
        type: "draft.would_skip", symbol, message: `Repeat draft returned ${d.decision}`,
        data: { ...check.match, decision: d.decision, enterNow: d.enterNow, llmCallId: result.callId, costUsd: result.usage.costUsd },
      });
    }
    if (d.decision !== "thesis" || !d.thesis) {
      log.emit({ type: "thesis.passed", symbol, message: d.reason, data: { decision: d.decision, bearCase: d.bearCase, llmCallId: result.callId } });
      return [];
    }

    const fields: ThesisFields = { ...d.thesis, confidence: clamp01(d.thesis.confidence), newsIds: candidate.news.map((n) => n.id) };
    capEntry(ctx, symbol, null, fields, fields);
    let thesis: Thesis;
    try {
      thesis = createThesis(db, {
        symbol,
        fields,
        runId: ctx.runId,
        catalystPrice: candidate.snapshot.price.last,
        now: ctx.now,
      });
    } catch (err) {
      // One open thesis per symbol is enforced by the database.
      log.emit({ type: "thesis.create_failed", level: "warn", symbol, message: err instanceof Error ? err.message : String(err) });
      return [];
    }
    log.emit({
      type: "thesis.created", symbol, thesisId: thesis.id, message: `${thesis.current.horizon}: ${thesis.current.catalyst}`,
      data: { ...thesis.current, catalystPrice: thesis.catalystPrice, enterNow: d.enterNow, reason: d.reason, bearCase: d.bearCase, llmCallId: result.callId },
    });
    if (!d.enterNow) return [];
    return [{ thesisId: thesis.id, symbol, action: "enter", trimFraction: null, reason: d.reason, source: "draft", closeReason: null, swapFor: symbolOf(d.swapFor) }];
  }

  return {
    async decide(ctx) {
      // Re-read each thesis so a review never works from a copy that an earlier step in this run has changed.
      const theses = ctx.openTheses.map((t) => getThesis(db, t.id)).filter((t): t is Thesis => t !== null && t.status !== "closed");
      const before = holdingsFor(db, ctx, new Set());
      const reviewed = await mapPool(theses, concurrency, (thesis) => review(ctx, thesis, before));
      const intents = reviewed.flat();
      const saleProposed = intents.some((i) => i.action === "exit" || i.action === "trim") ||
        (ctx.portfolio.openPositions >= ctx.portfolio.maxOpenPositions && listOpenTheses(db).some((t) => needsExit(t, ctx)));
      const cache = draftCooldown(db, ctx, saleProposed, mode);
      // Built again after the reviews: they may have changed a holding's confidence or decided to sell it.
      const holdings = holdingsFor(db, ctx, new Set(intents.filter((i) => i.action === "exit").map((i) => i.symbol)));
      const drafted = await mapPool(ctx.candidates, concurrency, (candidate) => draft(ctx, candidate, holdings, cache));
      cache.save();
      return [...intents, ...drafted.flat()];
    },
  };
}
