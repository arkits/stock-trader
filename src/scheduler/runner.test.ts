import { expect, test } from "bun:test";
import { createFakeAlpaca } from "../alpaca/fake";
import { AlpacaError } from "../alpaca/types";
import { openDb } from "../db";
import { runs } from "../db/schema";
import { flush, testConfig } from "../testing";
import { type RunHandler, type RunOutcome, createRunner } from "./runner";

const session = { date: "2026-12-08", open: "2026-12-08T14:30:00.000Z", close: "2026-12-08T21:00:00.000Z" };
const ok: RunOutcome = { status: "ok", summary: { llmFailures: 0 } };

function setup(opts: { handler?: RunHandler; calendar?: typeof session[]; runTimeoutMs?: number } = {}) {
  const db = openDb(":memory:");
  const fake = createFakeAlpaca({ calendar: opts.calendar ?? [session] });
  const clock = { t: new Date("2026-12-08T14:45:10.000Z") };
  const sent: string[] = [];
  const seen: Parameters<RunHandler>[0][] = [];
  const outcomes: Array<RunOutcome | Error> = [];
  const reported: Array<[string, unknown]> = [];
  const handler: RunHandler =
    opts.handler ??
    (async (run) => {
      seen.push(run);
      const next = outcomes.shift() ?? ok;
      if (next instanceof Error) throw next;
      return next;
    });
  const runner = createRunner({
    db,
    trading: fake.trading,
    config: testConfig(),
    handler: async (run) => {
      if (opts.handler) seen.push(run);
      return handler(run);
    },
    alerts: { send: async (title) => void sent.push(title) },
    now: () => clock.t,
    runTimeoutMs: opts.runTimeoutMs,
    report: (e, error) => void reported.push([e.type, error]),
  });
  const at = (iso: string) => {
    clock.t = new Date(iso);
  };
  const rows = () => db.select().from(runs).orderBy(runs.id).all();
  return { db, fake, runner, clock, at, sent, seen, outcomes, rows, reported };
}

/** Runs the tick at each given HH:MM (UTC) on the session day. */
async function tickAt(s: ReturnType<typeof setup>, ...times: string[]) {
  for (const hhmm of times) {
    s.at(`2026-12-08T${hhmm}:05.000Z`);
    await s.runner.poll();
  }
}

test("a due slot runs once even if poll is called twice", async () => {
  const s = setup();
  s.outcomes.push({ status: "ok", summary: { llmFailures: 0, intents: 2 } });
  await s.runner.poll();
  await s.runner.poll();
  expect(s.seen.length).toBe(1);
  expect(s.seen[0]).toMatchObject({
    slot: { kind: "tick", scheduledFor: "2026-12-08T14:45:00.000Z", canTrade: true, isLastTick: false },
    session,
  });
  const rows = s.rows();
  expect(rows.length).toBe(1);
  expect(rows[0]).toMatchObject({
    id: s.seen[0]!.id, kind: "tick", scheduledFor: "2026-12-08T14:45:00.000Z", status: "ok", canTrade: true,
    startedAt: "2026-12-08T14:45:10.000Z", finishedAt: "2026-12-08T14:45:10.000Z", summary: { llmFailures: 0, intents: 2 }, error: null,
  });
});

test("no slot on a holiday", async () => {
  const s = setup({ calendar: [] });
  await s.runner.poll();
  expect(s.seen.length).toBe(0);
  expect(s.rows().length).toBe(0);
});

test("nothing runs between slots", async () => {
  const s = setup();
  s.at("2026-12-08T14:52:00.000Z");
  await s.runner.poll();
  expect(s.rows().length).toBe(0);
});

test("a slot due while another run is in progress is recorded skipped", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const s = setup({ handler: async () => (await gate, ok) });
  const first = s.runner.poll();
  await flush();
  expect(s.runner.status().running).toBe(true);
  s.at("2026-12-08T15:00:05.000Z");
  await s.runner.poll();
  await s.runner.poll();
  release();
  await first;
  expect(s.seen.length).toBe(1);
  expect(s.rows().map((r) => [r.scheduledFor, r.status])).toEqual([
    ["2026-12-08T14:45:00.000Z", "ok"],
    ["2026-12-08T15:00:00.000Z", "skipped"],
  ]);
  expect(s.runner.status().running).toBe(false);
});

test("handler throw → status failed, error stored, one Run failed alert", async () => {
  const s = setup();
  s.outcomes.push(new AlpacaError(500, "GET /v2/account → 500: boom"));
  await s.runner.poll();
  expect(s.rows()[0]).toMatchObject({ status: "failed", error: "GET /v2/account → 500: boom", finishedAt: "2026-12-08T14:45:10.000Z" });
  expect(s.sent).toEqual(["Run failed"]);
});

test("second consecutive failure does not alert again; next success sends Recovered", async () => {
  const s = setup();
  s.outcomes.push(new Error("one"), new Error("two"), ok, ok);
  await tickAt(s, "14:45", "15:00");
  expect(s.sent).toEqual(["Run failed"]);
  await tickAt(s, "15:15", "15:30");
  expect(s.sent).toEqual(["Run failed", "Recovered"]);
  expect(s.rows().map((r) => r.status)).toEqual(["failed", "failed", "ok", "ok"]);
});

test("a skipped slot between two failures does not restart the alert streak", async () => {
  const s = setup();
  s.outcomes.push(new Error("one"), new Error("two"));
  await tickAt(s, "14:45");
  s.db.insert(runs).values({ kind: "tick", scheduledFor: "2026-12-08T15:00:00.000Z", status: "skipped", canTrade: true }).run();
  await tickAt(s, "15:15");
  expect(s.sent).toEqual(["Run failed"]);
});

test("handler exceeding runTimeoutMs → failed with error timeout", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const s = setup({ handler: async () => (await gate, ok), runTimeoutMs: 20 });
  await s.runner.poll();
  expect(s.rows()[0]).toMatchObject({ status: "failed", error: "timeout" });
  expect(s.sent).toEqual(["Run failed"]);
  // The abandoned handler is still going, so the next slot must not start a second pipeline beside it.
  await tickAt(s, "15:00");
  expect(s.rows().map((r) => r.status)).toEqual(["failed", "skipped"]);
  release();
  await s.runner.idle();
  expect(s.rows().map((r) => r.status)).toEqual(["failed", "skipped"]);
  await tickAt(s, "15:15");
  expect(s.rows().at(-1)).toMatchObject({ scheduledFor: "2026-12-08T15:15:00.000Z", status: "ok" });
});

test("recoverInterrupted marks running rows failed with error interrupted", () => {
  const s = setup();
  s.db.insert(runs).values([
    { kind: "tick", scheduledFor: "2026-12-08T14:45:00.000Z", status: "running", canTrade: true, startedAt: "2026-12-08T14:45:02.000Z" },
    { kind: "premarket", scheduledFor: "2026-12-08T14:00:00.000Z", status: "ok", canTrade: false },
  ]).run();
  s.runner.recoverInterrupted();
  expect(s.rows().map((r) => [r.kind, r.status, r.error, r.finishedAt])).toEqual([
    ["tick", "failed", "interrupted", "2026-12-08T14:45:10.000Z"],
    ["premarket", "ok", null, null],
  ]);
});

test("after recoverInterrupted the next due slot runs", async () => {
  const s = setup();
  s.db.insert(runs).values({ kind: "tick", scheduledFor: "2026-12-08T14:45:00.000Z", status: "running", canTrade: true }).run();
  s.runner.recoverInterrupted();
  await s.runner.poll(); // 14:45 already has a row, so it is not re-run
  expect(s.seen.length).toBe(0);
  await tickAt(s, "15:00");
  expect(s.seen.length).toBe(1);
  expect(s.rows().map((r) => r.status)).toEqual(["failed", "ok"]);
  expect(s.sent).toEqual(["Recovered"]);
});

test("third consecutive run with llmFailures alerts once", async () => {
  const s = setup();
  const bad: RunOutcome = { status: "ok", summary: { llmFailures: 2 } };
  s.outcomes.push(ok, bad, bad, bad, bad, ok, bad);
  await tickAt(s, "14:45", "15:00", "15:15");
  expect(s.sent).toEqual([]);
  await tickAt(s, "15:30");
  expect(s.sent).toEqual(["LLM failing"]);
  await tickAt(s, "15:45", "16:00", "16:15");
  expect(s.sent).toEqual(["LLM failing"]);
});

test("after an LLM failing alert, the first clean run that used the model sends LLM recovered", async () => {
  const s = setup();
  const bad: RunOutcome = { status: "partial", summary: { llmFailures: 2, llmCalls: 2 } };
  const quiet: RunOutcome = { status: "ok", summary: { llmFailures: 0, llmCalls: 0 } }; // nothing to ask the model: proves nothing
  const good: RunOutcome = { status: "ok", summary: { llmFailures: 0, llmCalls: 3 } };
  s.outcomes.push(ok, bad, bad, bad, quiet, good, good, bad, bad, bad);
  await tickAt(s, "14:45", "15:00", "15:15", "15:30", "15:45");
  expect(s.sent).toEqual(["LLM failing"]);
  await tickAt(s, "16:00", "16:15");
  expect(s.sent).toEqual(["LLM failing", "LLM recovered"]);
  await tickAt(s, "16:30", "16:45", "17:00");
  expect(s.sent).toEqual(["LLM failing", "LLM recovered", "LLM failing"]);
});

test("runManual sets canTrade from the clock and returns the run id", async () => {
  const s = setup();
  s.fake.state.clock.isOpen = false;
  const id = await s.runner.runManual();
  await s.runner.idle();
  expect(s.seen[0]).toMatchObject({ id, slot: { kind: "manual", scheduledFor: "2026-12-08T14:45:10.000Z", canTrade: false, isLastTick: false }, session });
  expect(s.rows()[0]).toMatchObject({ id, kind: "manual", status: "ok", canTrade: false });

  s.fake.state.clock.isOpen = true;
  s.at("2026-12-08T14:50:00.000Z");
  await s.runner.runManual();
  await s.runner.idle();
  expect(s.seen[1]!.slot.canTrade).toBe(true);
});

test("runManual refuses while a run is in progress", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const s = setup({ handler: async () => (await gate, ok) });
  const first = s.runner.poll();
  await flush();
  await expect(s.runner.runManual()).rejects.toThrow("already in progress");
  release();
  await first;
});

test("a calendar error does not throw out of poll and is retried next poll", async () => {
  const s = setup();
  s.fake.state.failNext.getCalendar = new AlpacaError(503, "unavailable");
  await s.runner.poll();
  expect(s.rows().length).toBe(0);
  await s.runner.poll();
  expect(s.rows().map((r) => r.status)).toEqual(["ok"]);
});

test("status reports the last run and the next slot", async () => {
  const s = setup();
  expect(s.runner.status()).toEqual({ running: false, lastRun: null, nextSlot: null });
  await s.runner.poll();
  const st = s.runner.status();
  expect(st.lastRun).toMatchObject({ kind: "tick", status: "ok" });
  expect(st.nextSlot).toMatchObject({ kind: "tick", scheduledFor: "2026-12-08T15:00:00.000Z" });
});

test("a failed run is reported with the error the handler threw", async () => {
  const s = setup();
  const boom = new TypeError("boom");
  s.outcomes.push(boom);
  await s.runner.poll();
  expect(s.reported.length).toBe(1);
  expect(s.reported[0]![0]).toBe("run.failed");
  expect(s.reported[0]![1]).toBe(boom);
});

test("a calendar outage is reported once with its error, not on every poll", async () => {
  const s = setup();
  const down = new AlpacaError(503, "calendar down");
  s.fake.trading.getCalendar = async () => { throw down; };
  await s.runner.poll();
  await s.runner.poll();
  expect(s.reported.length).toBe(1);
  expect(s.reported[0]![0]).toBe("scheduler.error");
  expect(s.reported[0]![1]).toBe(down);
});
