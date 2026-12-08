import type { Db } from "../db";
import { events } from "../db/schema";

export type Now = () => Date;

export type EventInput = {
  type: string;
  level?: "info" | "warn" | "error";
  symbol?: string;
  thesisId?: number;
  message: string;
  data?: unknown;
};

export interface EventLog {
  emit(e: EventInput): void;
}

/** Append-only audit log: one row per event plus the same event as a JSON line on stdout. */
export function createEventLog(
  db: Db,
  runId: number | null,
  opts: { now?: Now; out?: (line: string) => void } = {}
): EventLog {
  const now = opts.now ?? (() => new Date());
  // Tests exercise the log through the database; the stdout copy is for `dokku logs`.
  const out = opts.out ?? (process.env.NODE_ENV === "test" ? () => {} : (line: string) => console.log(line));
  let seq = 0;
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
      out(JSON.stringify(row));
    },
  };
}
