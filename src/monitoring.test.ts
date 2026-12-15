import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

// Sentry keeps global state and hooks process crashes, so every case runs in its own process and sends to a local
// stand-in for Sentry's ingest endpoint.
let server: ReturnType<typeof Bun.serve>;
let received: Array<Record<string, any>> = [];
/** Everything else the SDK sent, by envelope item type. Batched items (spans, logs) are unpacked. */
let sent: Record<string, Array<Record<string, any>>> = {};

beforeAll(() => {
  server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const zipped = req.headers.get("content-encoding") === "gzip";
      const body = new Uint8Array(await req.arrayBuffer());
      const lines = new TextDecoder().decode(zipped ? Bun.gunzipSync(body) : body).split("\n").filter(Boolean).map((l) => JSON.parse(l));
      lines.forEach((line, i) => {
        if (line.type === "event") received.push(lines[i + 1]);
        else if (["span", "log", "check_in"].includes(line.type)) (sent[line.type] ??= []).push(...(lines[i + 1].items ?? [lines[i + 1]]));
      });
      return Response.json({});
    },
  });
});
afterAll(() => void server.stop(true));
beforeEach(() => {
  received = [];
  sent = {};
});

async function run(script: string, env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, "-e", `import * as m from "${import.meta.dir}/monitoring.ts";\n${script}`], {
    env: { PATH: process.env.PATH!, SENTRY_DSN: `http://key@127.0.0.1:${server.port}/1`, ...env }, stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  return { code, stdout };
}
const row = (over: object) =>
  JSON.stringify({ runId: 7, type: "order.rejected", level: "error", symbol: "NVDA", thesisId: 3, message: "no buying power", data: { qty: 2 }, ...over });

test("without SENTRY_DSN nothing is set up and reporting is a no-op", async () => {
  const { code, stdout } = await run(`console.log(m.initMonitoring()); m.reportEvent(${row({})}); await m.flushMonitoring();`, { SENTRY_DSN: "" });
  expect([code, stdout.trim()]).toEqual([0, "false"]);
  expect(received).toEqual([]);
});

test("an event is sent with its run, symbol, data, release and environment, grouped by type", async () => {
  await run(`m.initMonitoring(); m.reportEvent(${row({})}); await m.flushMonitoring();`, { GIT_REV: "abc123", NODE_ENV: "production" });
  expect(received.length).toBe(1);
  expect(received[0]).toMatchObject({
    message: "order.rejected: no buying power", level: "error", release: "abc123", environment: "production", fingerprint: ["order.rejected"],
    tags: { type: "order.rejected", symbol: "NVDA", runId: 7 }, contexts: { event: { thesisId: 3, data: { qty: 2 } } },
  });
});

test("an event carrying an error is sent as that exception, with its stack", async () => {
  await run(`m.initMonitoring(); m.reportEvent(${row({ type: "run.failed" })}, new TypeError("boom")); await m.flushMonitoring();`);
  expect(received.length).toBe(1);
  expect(received[0]!.exception.values[0]).toMatchObject({ type: "TypeError", value: "boom" });
  expect(received[0]!.exception.values[0].stacktrace.frames.length).toBeGreaterThan(0);
  expect(received[0]!.tags).toMatchObject({ type: "run.failed", runId: 7 });
});

test("request URLs and console output are never attached", async () => {
  await run(`m.initMonitoring(); await fetch("http://127.0.0.1:${"${PORT}"}/message?token=s3cret", { method: "POST", body: "{}" }).catch(() => {});
    console.log("s3cret"); m.reportEvent(${row({})}); await m.flushMonitoring();`.replace("${PORT}", String(server.port)));
  expect(received.length).toBe(1);
  expect(JSON.stringify(received[0]!.breadcrumbs ?? [])).not.toContain("s3cret");
  expect(received[0]!.request).toBeUndefined();
});

test("a crash is reported and still ends the process, so Dokku restarts it", async () => {
  for (const crash of [`setTimeout(() => { throw new Error("crash") }, 5);`, `void Promise.reject(new Error("crash"));`, `throw new Error("crash");`]) {
    received = [];
    const { code } = await run(`m.initMonitoring(); setInterval(() => {}, 1000); ${crash}`);
    expect(code).not.toBe(0);
    expect(received.map((e) => e.exception?.values[0].value)).toEqual(["crash"]);
  }
}, 20_000);

const attrs = (item: Record<string, any>) => Object.fromEntries(Object.entries(item.attributes).map(([k, v]) => [k, (v as any).value]));

test("a run, its model calls, its logs and the error that ended it share one trace", async () => {
  await run(`m.initMonitoring();
    await m.inNewTrace(async () => {
      await m.traceRun({ id: 7, kind: "tick" }, async () => {
        m.logEvent(${row({ type: "run.started", level: "info" })});
        await m.traceModelCall({ provider: "claude-sdk", model: "claude-haiku-5-5", purpose: "thesis.review", tier: "cheap", symbol: "NVDA" },
          async () => ({ model: "claude-haiku-5-5-20260101", usage: { inputTokens: 10, outputTokens: 4, costUsd: 0.01 } }));
        throw new Error("run broke");
      }).catch(async (err) => { await Bun.sleep(1); m.reportEvent(${row({ type: "run.failed" })}, err); });
    });
    await m.flushMonitoring();`);
  const runSpan = sent.span!.find((s) => s.name === "run tick")!;
  const call = sent.span!.find((s) => s.name === "chat claude-haiku-5-5")!;
  expect(runSpan).toMatchObject({ is_segment: true, status: "error" });
  expect(attrs(runSpan)).toMatchObject({ "sentry.op": "bot.run", runId: 7 });
  expect(call.parent_span_id).toBe(runSpan.span_id);
  expect(attrs(call)).toMatchObject({
    "sentry.op": "gen_ai.chat", "gen_ai.operation.name": "chat", "gen_ai.provider.name": "anthropic", "gen_ai.request.model": "claude-haiku-5-5",
    "gen_ai.response.model": "claude-haiku-5-5-20260101", "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 4,
    "gen_ai.agent.name": "thesis.review", symbol: "NVDA", tier: "cheap",
  });
  const trace = runSpan.trace_id;
  expect([call.trace_id, sent.log![0]!.trace_id, received[0]!.contexts.trace.trace_id]).toEqual([trace, trace, trace]);
});

test("a failed model call marks its span with the kind of failure and rethrows", async () => {
  const { stdout } = await run(`m.initMonitoring();
    const { LlmError } = await import("${import.meta.dir}/llm/types.ts");
    const err = await m.traceModelCall({ provider: "openrouter", model: "x", purpose: "triage", tier: "cheap", symbol: null }, async () => { throw new LlmError("timeout", "slow"); }).catch((e) => e);
    console.log(err.kind); await m.flushMonitoring();`);
  expect(stdout.trim()).toBe("timeout");
  expect(sent.span![0]!.status).toBe("error");
  expect(attrs(sent.span![0]!)).toMatchObject({ "error.type": "timeout", "gen_ai.provider.name": "openrouter" });
});

test("an event is sent as a log with its level and searchable fields", async () => {
  await run(`m.initMonitoring(); m.logEvent(${row({ level: "warn" })}); await m.flushMonitoring();`);
  expect(sent.log!.length).toBe(1);
  expect(sent.log![0]).toMatchObject({ level: "warn", body: "order.rejected: no buying power" });
  expect(attrs(sent.log![0]!)).toMatchObject({ type: "order.rejected", symbol: "NVDA", runId: 7, thesisId: 3, data: '{"qty":2}' });
  expect(received).toEqual([]);
});

test("the heartbeat checks in at most once per interval, and only in production", async () => {
  const beats = `const t = (min) => new Date(Date.UTC(2026, 11, 14, 15, min));
    m.initMonitoring(); for (const min of [0, 1, 14, 15, 16]) m.heartbeat(t(min)); await m.flushMonitoring();`;
  await run(beats, { NODE_ENV: "production" });
  expect(sent.check_in!.length).toBe(2);
  expect(sent.check_in![0]).toMatchObject({
    monitor_slug: "stock-trader-heartbeat", status: "ok", monitor_config: { schedule: { type: "interval", value: 15, unit: "minute" } },
  });
  sent = {};
  await run(beats, { NODE_ENV: "development" });
  expect(sent.check_in).toBeUndefined();
});

test("without SENTRY_DSN traced work still runs and returns its value", async () => {
  const { stdout } = await run(`m.initMonitoring(); m.heartbeat(); m.logEvent(${row({})});
    console.log(await m.inNewTrace(() => m.traceRun({ id: 1, kind: "tick" }, async () => "done")));`, { SENTRY_DSN: "" });
  expect(stdout.trim()).toBe("done");
});
