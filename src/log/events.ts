import { eq, max } from "drizzle-orm";
import type { Db } from "../db";
import { events } from "../db/schema";
import { LLM_FAILURE_EVENTS } from "../decider/types";
import { type ReportableEvent, logEvent, reportEvent } from "../monitoring";

export type Now = () => Date;

export type EventInput = {
  type: string;
  level?: "info" | "warn" | "error";
  symbol?: string;
  thesisId?: number;
  message: string;
  data?: unknown;
  /** The error behind the event. Not stored; it gives the Sentry report its stack. */
  error?: unknown;
};

export type Report = (event: ReportableEvent, error?: unknown) => void;

export interface EventLog {
  emit(e: EventInput): void;
}

/**
 * Append-only audit log: one row per event plus the same event as a JSON line on stdout.
 * With Sentry on, every event is also a Sentry log. Errors open issues there, and so do failed model calls: once per
 * type, because an outage fails every call in the run.
 */
export function createEventLog(
  db: Db,
  runId: number | null,
  opts: { now?: Now; out?: (line: string) => void; report?: Report; account?: string } = {}
): EventLog {
  const now = opts.now ?? (() => new Date());
  // Tests exercise the log through the database; the stdout copy is for `dokku logs`.
  const out = opts.out ?? (process.env.NODE_ENV === "test" ? () => {} : (line: string) => console.log(line));
  const report = opts.report ?? reportEvent;
  const reportedFailures = new Set<string>();
  const shouldReport = (type: string, level: string): boolean => {
    if (level === "error") return true;
    if (!(LLM_FAILURE_EVENTS as readonly string[]).includes(type) || reportedFailures.has(type)) return false;
    reportedFailures.add(type);
    return true;
  };
  // A run can have more than one log (the runner writes its own after the handler's); its sequence carries on.
  let seq =
    runId === null ? 0 : (db.select({ last: max(events.seq) }).from(events).where(eq(events.runId, runId)).get()?.last ?? -1) + 1;
  return {
    emit(e) {
      const row = {
        runId,
        ts: now().toISOString(),
        seq: seq++,
        type: e.type,
        level: e.level ?? ("info" as const),
        symbol: e.symbol ?? null,
        thesisId: e.thesisId ?? null,
        message: e.message,
        data: e.data ?? null,
      };
      db.insert(events).values(row).run();
      // The stored row needs no account: each account has its own database. The shared outputs do.
      const shared = opts.account ? { ...row, account: opts.account } : row;
      out(JSON.stringify(shared));
      try {
        logEvent(shared);
        if (shouldReport(row.type, row.level)) report(shared, e.error);
      } catch (err) {
        // Reporting a problem must never become one: the event is already stored.
        console.error(`[monitoring] could not report ${row.type}: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}
