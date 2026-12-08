import { expect, test } from "bun:test";
import { z } from "zod";
import { createOpenRouterProvider } from "./openrouter";
import { LlmError, type LlmRequest } from "./types";

const schema = z.object({ a: z.number() });
const req: LlmRequest<{ a: number }> = { tier: "cheap", purpose: "triage", system: "SYS", user: "USR", schema };
const signal = new AbortController().signal;

function stub(responses: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)]!;
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const okBody = (content: string) => ({
  model: "m-actual",
  choices: [{ message: { content } }],
  usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.001 },
});

test("sends strict json_schema and parses the content", async () => {
  const { calls, fetchFn } = stub([{ status: 200, body: okBody('{"a":1}') }]);
  const p = createOpenRouterProvider({ apiKey: "KEY", fetch: fetchFn });
  const res = await p.generate(req, "m", signal);

  expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
  expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer KEY");
  const body = JSON.parse(calls[0]!.init.body as string);
  expect(body.model).toBe("m");
  expect(body.response_format.type).toBe("json_schema");
  expect(body.response_format.json_schema.strict).toBe(true);
  expect(body.response_format.json_schema.schema.properties.a.type).toBe("number");
  expect(body.messages).toEqual([
    { role: "system", content: "SYS" },
    { role: "user", content: "USR" },
  ]);
  expect(res).toEqual({
    data: { a: 1 }, raw: '{"a":1}', model: "m-actual", usage: { inputTokens: 10, outputTokens: 2, costUsd: 0.001 },
  });
});

test("401 → auth, 429 → rate_limit, 500 → other", async () => {
  for (const [status, kind] of [[401, "auth"], [429, "rate_limit"], [500, "other"]] as const) {
    const { fetchFn } = stub([{ status, body: { error: { message: "nope" } } }]);
    const p = createOpenRouterProvider({ apiKey: "KEY", fetch: fetchFn });
    const err = await p.generate(req, "m", signal).catch((e) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(err.kind).toBe(kind);
  }
});

test("content failing the schema is retried once, then invalid_output", async () => {
  const { calls, fetchFn } = stub([{ status: 200, body: okBody('{"a":"x"}') }]);
  const p = createOpenRouterProvider({ apiKey: "KEY", fetch: fetchFn });
  const err = await p.generate(req, "m", signal).catch((e) => e);
  expect(err.kind).toBe("invalid_output");
  expect(calls.length).toBe(2);
});

test("a valid second attempt succeeds", async () => {
  const { calls, fetchFn } = stub([
    { status: 200, body: okBody("not json") },
    { status: 200, body: okBody('{"a":5}') },
  ]);
  const res = await createOpenRouterProvider({ apiKey: "KEY", fetch: fetchFn }).generate(req, "m", signal);
  expect(res.data).toEqual({ a: 5 });
  expect(calls.length).toBe(2);
});
