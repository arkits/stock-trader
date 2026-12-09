import { expect, test } from "bun:test";
import { z } from "zod";
import { createClaudeSdkProvider } from "./claude-sdk";
import { toJsonSchema } from "./json-schema";
import { LlmError, type LlmRequest } from "./types";

const schema = z.object({ a: z.number() });
const req: LlmRequest<{ a: number }> = { tier: "cheap", purpose: "triage", system: "SYS", user: "USR", schema };
const signal = new AbortController().signal;

function fakeQuery(messages: unknown[], opts: { throwAfter?: boolean } = {}) {
  const calls: Array<{ prompt: string; options: Record<string, any> }> = [];
  const query = (args: { prompt: string; options: Record<string, any> }) => {
    calls.push(args);
    return (async function* () {
      for (const m of messages) yield m;
      if (opts.throwAfter) throw new Error("session ended with an error");
    })();
  };
  return { calls, query: query as any };
}

const success = {
  type: "result", subtype: "success", is_error: false, result: "", structured_output: { a: 1 }, total_cost_usd: 0.01,
  usage: { input_tokens: 5, output_tokens: 3 }, modelUsage: { "claude-haiku-5-5": {} },
};

test("calls query with the single-shot options", async () => {
  const { calls, query } = fakeQuery([success]);
  await createClaudeSdkProvider({ query }).generate(req, "m", signal);
  const { prompt, options } = calls[0]!;
  expect(prompt).toBe("USR");
  expect(options.model).toBe("m");
  expect(options.systemPrompt).toBe("SYS");
  expect(options.tools).toEqual([]);
  expect(options.settingSources).toEqual([]);
  expect(options.persistSession).toBe(false);
  expect(options.strictMcpConfig).toBe(true);
  // A clean answer takes 2 turns and every schema retry adds one; 4 left Haiku a single retry and it ran out.
  expect(options.maxTurns).toBe(8);
  expect(options.outputFormat).toEqual({ type: "json_schema", schema: toJsonSchema(schema) });
  expect(options.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
  expect(options.abortController).toBeInstanceOf(AbortController);
});

test("reads structured_output from a success result", async () => {
  const { query } = fakeQuery([{ type: "system", subtype: "init" }, success]);
  const res = await createClaudeSdkProvider({ query }).generate(req, "claude-haiku-5-5", signal);
  expect(res).toEqual({
    data: { a: 1 }, raw: '{"a":1}', model: "claude-haiku-5-5",
    usage: { inputTokens: 5, outputTokens: 3, costUsd: 0.01 },
  });
});

test("error_max_structured_output_retries → invalid_output, even when the stream then throws", async () => {
  const { query } = fakeQuery(
    [{ type: "result", subtype: "error_max_structured_output_retries", is_error: true, errors: ["bad"] }],
    { throwAfter: true }
  );
  const err = await createClaudeSdkProvider({ query }).generate(req, "m", signal).catch((e) => e);
  expect(err).toBeInstanceOf(LlmError);
  expect(err.kind).toBe("invalid_output");
});

test("is_error with api_error_status 401 → auth; 429 → rate_limit", async () => {
  for (const [status, kind] of [[401, "auth"], [429, "rate_limit"]] as const) {
    const { query } = fakeQuery([{ ...success, is_error: true, api_error_status: status, structured_output: undefined }]);
    const err = await createClaudeSdkProvider({ query }).generate(req, "m", signal).catch((e) => e);
    expect(err.kind).toBe(kind);
  }
});

test("success without structured_output → invalid_output", async () => {
  const { query } = fakeQuery([{ ...success, structured_output: undefined }]);
  const err = await createClaudeSdkProvider({ query }).generate(req, "m", signal).catch((e) => e);
  expect(err.kind).toBe("invalid_output");
});

test("structured_output failing the Zod schema → invalid_output", async () => {
  const { query } = fakeQuery([{ ...success, structured_output: { a: "x" } }]);
  const err = await createClaudeSdkProvider({ query }).generate(req, "m", signal).catch((e) => e);
  expect(err.kind).toBe("invalid_output");
});

test("a stream that throws with no result → other", async () => {
  const { query } = fakeQuery([], { throwAfter: true });
  const err = await createClaudeSdkProvider({ query }).generate(req, "m", signal).catch((e) => e);
  expect(err).toBeInstanceOf(LlmError);
  expect(err.kind).toBe("other");
});

test("records the model that was asked for, not a helper model the SDK also used, and counts cached input tokens", async () => {
  const provider = createClaudeSdkProvider({
    query: async function* () {
      yield {
        type: "result", subtype: "success", is_error: false, structured_output: { ok: true }, total_cost_usd: 0.06,
        usage: { input_tokens: 2, cache_creation_input_tokens: 1500, cache_read_input_tokens: 700, output_tokens: 900 },
        modelUsage: {
          "claude-haiku-5-5-20260101": { inputTokens: 300, outputTokens: 20, costUSD: 0.001 },
          "claude-opus-5-5-20260201": { inputTokens: 2, outputTokens: 900, costUSD: 0.059 },
        },
      };
    },
  });
  const res = await provider.generate(
    { tier: "strong", purpose: "thesis.review", system: "s", user: "u", schema: z.object({ ok: z.boolean() }) },
    "claude-opus-5-5",
    new AbortController().signal
  );
  expect(res.model).toBe("claude-opus-5-5-20260201");
  expect(res.usage).toEqual({ inputTokens: 2202, outputTokens: 900, costUsd: 0.06 });
});

test("falls back to the requested model name when the SDK reports no matching usage", async () => {
  const provider = createClaudeSdkProvider({
    query: async function* () {
      yield { type: "result", subtype: "success", structured_output: { ok: true }, modelUsage: { "some-helper": { outputTokens: 5 } } };
    },
  });
  const res = await provider.generate(
    { tier: "cheap", purpose: "triage", system: "s", user: "u", schema: z.object({ ok: z.boolean() }) },
    "claude-haiku-5-5",
    new AbortController().signal
  );
  expect(res.model).toBe("claude-haiku-5-5");
});
