import { and, desc, eq, lte, notInArray } from "drizzle-orm";
import type { Alerts } from "../alerts";
import type { CalendarDay, TradingClient } from "../alpaca/types";
import type { Config } from "../config";
import type { Db } from "../db";
import { runs } from "../db/schema";
import { getSetting, setSetting } from "../db/settings";
import { etDate } from "../lib/time";
import { type Now, type Report, createEventLog } from "../log/events";
import { heartbeat, inNewTrace, traceRun } from "../monitoring";
import { type Slot, buildDaySchedule, dueSlot } from "./schedule";

export type RunOutcome = { status: "ok" | "partial"; summary: Record<string, unknown> };
export type RunHandler = (run: { id: number; slot: Slot; session: CalendarDay | null }) => Promise<RunOutcome>;
export type RunRow = typeof runs.$inferSelect;

const POLL_MS = 30_000;
const DEFAULT_RUN_TIMEOUT_MS = 12 * 60_000;

const LLM_ALERT_KEY = "llm_failing_alerted";

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const llmFailures = (row: RunRow | undefined): number => Number(row?.summary?.llmFailures ?? 0);

export function createRunner(deps: {
  db: Db;
  trading: TradingClient;
  config: Config;
  handler: RunHandler;
  alerts: Alerts;
  now?: Now;
  runTimeoutMs?: number;
  /** Where errors are reported. Default: Sentry. */
  report?: Report;
}) {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const runTimeoutMs = deps.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;

  /** Settles when the current handler has really finished, which can be after its run was recorded as a timeout. */
  let active: Promise<void> | null = null;
  let day: { date: string; session: CalendarDay | null; slots: Slot[] } | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastPollError: string | null = null;

  async function today() {
    const date = etDate(now());
    if (day?.date !== date) {
      const sessions = await deps.trading.getCalendar(date, date);
      const session = sessions.find((s) => s.date === date) ?? null;
      day = { date, session, slots: session ? buildDaySchedule(session, deps.config.loopIntervalMinutes, deps.config.tickOffsetMinutes) : [] };
    }
    return day;
  }

  /** Inserts the run row. Null means the (kind, scheduledFor) key is taken: someone already owns this slot. */
  function claim(slot: Slot, status: "running" | "skipped"): number | null {
    const row = db
      .insert(runs)
      .values({
        kind: slot.kind,
        scheduledFor: slot.scheduledFor,
        status,
        canTrade: slot.canTrade,
        startedAt: status === "running" ? now().toISOString() : null,
      })
      .onConflictDoNothing()
      .returning({ id: runs.id })
      .get();
    return row?.id ?? null;
  }

  async function sendAlerts(id: number, cause?: unknown): Promise<void> {
    const recent = db
      .select()
      .from(runs)
      .where(and(lte(runs.id, id), notInArray(runs.status, ["skipped", "running"])))
      .orderBy(desc(runs.id))
      .limit(4)
      .all();
    const [current, previous] = recent;
    if (!current || current.id !== id) return;
    const log = createEventLog(db, id, { now, report: deps.report });
    const label = `${current.kind} ${current.scheduledFor}`;
    const send = async (title: string, message: string, priority: number) => {
      await deps.alerts.send(title, message, priority);
      log.emit({ type: "alert.sent", message: `${title}: ${message}`, data: { title, priority } });
    };

    if (current.status === "failed") {
      log.emit({ type: "run.failed", level: "error", message: current.error ?? "failed", error: cause });
      if (previous?.status !== "failed") await send("Run failed", `${label}: ${current.error ?? "unknown error"}`, 8);
    } else if (previous?.status === "failed") {
      await send("Recovered", `${label} finished ${current.status} after a failed run`, 5);
    }

    // One alert when the model goes down, one when it is back. A run that asked the model nothing proves neither.
    const alerted = getSetting(db, LLM_ALERT_KEY) === "true";
    const streak = recent.slice(0, 3);
    if (!alerted && streak.length === 3 && streak.every((r) => llmFailures(r) > 0)) {
      setSetting(db, LLM_ALERT_KEY, "true");
      await send("LLM failing", `Model calls failed in three runs in a row (latest: ${llmFailures(current)} in ${label})`, 8);
    } else if (alerted && current.status !== "failed" && llmFailures(current) === 0 && Number(current.summary?.llmCalls ?? 0) > 0) {
      setSetting(db, LLM_ALERT_KEY, "false");
      await send("LLM recovered", `${label}: every model call answered`, 5);
    }
  }

  async function record(id: number, result: { outcome: RunOutcome } | { error: string; cause?: unknown }): Promise<void> {
    const finishedAt = now().toISOString();
    if ("outcome" in result) {
      db.update(runs)
        .set({ status: result.outcome.status, summary: result.outcome.summary, finishedAt })
        .where(eq(runs.id, id))
        .run();
    } else {
      db.update(runs).set({ status: "failed", error: result.error, finishedAt }).where(eq(runs.id, id)).run();
    }
    await sendAlerts(id, "cause" in result ? result.cause : undefined);
  }

  /** Starts the handler. The returned promise settles once the run row is final (outcome, error or timeout). */
  function execute(id: number, slot: Slot, session: CalendarDay | null): Promise<void> {
    // The whole run, with the recording and alerts that follow it, so a failure is linked to what led up to it.
    return inNewTrace(() => executeTraced(id, slot, session));
  }

  function executeTraced(id: number, slot: Slot, session: CalendarDay | null): Promise<void> {
    let handlerStopped = false;
    const work = traceRun({ id, kind: slot.kind }, async () => deps.handler({ id, slot, session })).finally(() => {
      handlerStopped = true;
    });

    const recorded = new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (result: { outcome: RunOutcome } | { error: string; cause?: unknown }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        record(id, result).then(resolve, reject);
      };
      const timeout = setTimeout(() => finish({ error: "timeout" }), runTimeoutMs);
      work.then(
        (outcome) => finish({ outcome }),
        (err) => finish({ error: errorMessage(err), cause: err })
      );
    });

    // A timed-out handler cannot be cancelled. Stay busy until it stops so two pipelines never trade side by side.
    const done: Promise<void> = work
      .then(
        () => undefined,
        () => undefined
      )
      .then(() => recorded.catch(() => undefined))
      .finally(() => {
        if (active === done) active = null;
      });
    active = done;
    // In the normal case hand back only once the runner is free again; after a timeout, as soon as the row is final.
    return recorded.then(() => (handlerStopped ? done : undefined));
  }

  function report(where: string, err: unknown): void {
    const message = `${where}: ${errorMessage(err)}`;
    if (message === lastPollError) return; // one row per distinct problem, not one every 30 seconds
    lastPollError = message;
    createEventLog(db, null, { now, report: deps.report }).emit({ type: "scheduler.error", level: "error", message, error: err });
  }

  async function poll(): Promise<void> {
    let schedule: Awaited<ReturnType<typeof today>>;
    try {
      schedule = await today();
      lastPollError = null;
    } catch (err) {
      report("calendar", err);
      return;
    }
    const slot = dueSlot(schedule.slots, now());
    if (!slot) return;
    if (active) {
      claim(slot, "skipped");
      return;
    }
    const id = claim(slot, "running");
    if (id === null) return;
    await execute(id, slot, schedule.session);
  }

  return {
    /** A row left `running` belongs to a process that died. Close it so it cannot be mistaken for a live run. */
    recoverInterrupted(): void {
      db.update(runs)
        .set({ status: "failed", error: "interrupted", finishedAt: now().toISOString() })
        .where(eq(runs.status, "running"))
        .run();
    },

    poll,

    /** Starts a manual run and returns its id as soon as it is under way. Await `idle()` for the result. */
    async runManual(): Promise<number> {
      if (active) throw new Error("a run is already in progress");
      const clock = await deps.trading.getClock();
      const schedule = await today();
      if (active) throw new Error("a run is already in progress");
      const slot: Slot = { kind: "manual", scheduledFor: now().toISOString(), canTrade: clock.isOpen, isLastTick: false };
      const id = claim(slot, "running");
      if (id === null) throw new Error("a manual run was already started at this instant");
      execute(id, slot, schedule.session).catch((err) => report("manual run", err));
      return id;
    },

    /** Resolves when no handler is running. */
    async idle(): Promise<void> {
      while (active) await active;
    },

    start(): void {
      if (timer) return;
      this.recoverInterrupted();
      const tick = () => {
        heartbeat();
        void poll().catch((err) => report("poll", err));
      };
      timer = setInterval(tick, POLL_MS);
      tick();
    },

    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
    },

    status(): { running: boolean; lastRun: RunRow | null; nextSlot: Slot | null } {
      const lastRun = db.select().from(runs).orderBy(desc(runs.id)).limit(1).get() ?? null;
      const t = now();
      const slots = day?.date === etDate(t) ? day.slots : [];
      const nextSlot = slots.find((s) => new Date(s.scheduledFor).getTime() > t.getTime()) ?? null;
      return { running: active !== null, lastRun, nextSlot };
    },
  };
}
