import { openDb } from "../db";
import { draftCooldown } from "../decider/draft-cooldown";
import { NO_MARKET } from "../pipeline/signals";
import { DraftSchema } from "../decider/schemas";
import { withSwapField } from "./policy";
import type { Archive } from "./archive";
import { round } from "./broker";

/** Hold portfolio and shortlist fixed to audit actual outcomes independently of simulated fills. */
export function auditDrafts(archive: Archive) {
  const db = openDb(":memory:");
  let drafts = 0;
  let flagged = 0;
  let proposedEntries = 0;
  let cost = 0;
  let unpriced = 0;
  const outcomes = { pass: 0, thesis: 0, error: 0 };
  try {
    for (const frame of archive.frames) {
      const first = frame.calls[0]?.input;
      if (first && !frame.capacity) throw new Error("Missing archived portfolio. Export again to audit drafts.");
      const cache = draftCooldown(db, {
        now: new Date(first?.now ?? frame.at), session: frame.session, slot: frame.slot,
        portfolio: frame.capacity ?? { openPositions: 0, maxOpenPositions: 1 }, market: first?.market ?? NO_MARKET,
      }, frame.capacity?.saleProposed ?? true, "observe");
      for (const call of frame.calls) {
        if (call.purpose !== "thesis.draft") continue;
        drafts++;
        const { snapshot, news } = call.input;
        if (!snapshot) continue;
        const check = cache.check({ symbol: call.symbol, snapshot, news });
        const result = DraftSchema.safeParse(withSwapField(call.answer));
        const outcome = result.success ? result.data.decision : "error";
        if (check?.match) {
          flagged++;
          outcomes[outcome]++;
          if (result.success && result.data.decision === "thesis" && result.data.enterNow) proposedEntries++;
          if (call.costUsd == null) unpriced++;
          else cost += call.costUsd;
        }
        check?.record(outcome, call.id ?? 0);
      }
      cache.save();
    }
    return { drafts, flagged, outcomes, proposedEntries, estimatedCostUsd: round(cost), unpriced };
  } finally {
    db.$client.close();
  }
}
