import { expect, test } from "bun:test";
import { z } from "zod";
import { loadConfig } from "../config";
import { openDb } from "../db";
import { llmCalls } from "../db/schema";
import { createLlm } from "./index";
import { LlmError, type LlmProvider, type LlmRequest } from "./types";

const schema = z.object({ a: z.number() });
const req: LlmRequest<{ a: number }> = {
  tier: "strong", purpose: "thesis.review", system: "SYS", user: "USR", schema, symbol: "NVDA", thesisId: 4,
};

const config = loadConfig({
  APCA_API_KEY_ID: "k", APCA_API_SECRET_KEY: "s", CLAUDE_CODE_OAUTH_TOKEN: "t", LLM_FALLBACK_PROVIDER: "openrouter",
  OPENROUTER_API_KEY: "ok", OPENROUTER_MODEL_CHEAP: "or/cheap", OPENROUTER_MODEL_STRONG: "or/strong",
});

function provider(name: LlmProvider["name"], impl: (model: string, signal: AbortSignal) => Promise<unknown>) {
  const models: string[] = [];
  const p: LlmProvider = {
    name,
    async generate(_req, model, signal) {
      models.push(model);
      const data = await impl(model, signal);
      return { data: data as any, raw: JSON.stringify(data), model, usage: { inputTokens: 1, outputTokens: 2, costUsd: 0.5 } };
    },
  };
  return { p, models };
}

test("picks the model for the tier and logs the call", async () => {
  const db = openDb(":memory:");
  const claude = provider("claude-sdk", async () => ({ a: 1 }));
  const llm = createLlm({ config, db, providers: { "claude-sdk": claude.p }, now: () => new Date("2026-12-08T15:00:00Z") });
  const res = await llm.generate(req, 9);

  expect(claude.models).toEqual(["claude-opus-5-5"]);
  expect(res.data).toEqual({ a: 1 });
  expect(res.provider).toBe("claude-sdk");
  const rows = db.select().from(llmCalls).all();
  expect(rows.length).toBe(1);
  expect(rows[0]).toMatchObject({
    id: res.callId, runId: 9, provider: "claude-sdk", model: "claude-opus-5-5", tier: "strong", purpose: "thesis.review",
    symbol: "NVDA", thesisId: 4, systemPrompt: "SYS", userPrompt: "USR", rawResponse: '{"a":1}', parsed: { a: 1 },
    ok: true, error: null, inputTokens: 1, outputTokens: 2, costUsd: 0.5, ts: "2026-12-08T15:00:00.000Z",
  });
  expect(rows[0]!.latencyMs).toBeGreaterThanOrEqual(0);
});

test("a failed call is logged with ok false and rethrown", async () => {
  const db = openDb(":memory:");
  const claude = provider("claude-sdk", async () => { throw new LlmError("other", "bad gateway"); });
  const llm = createLlm({ config, db, providers: { "claude-sdk": claude.p } });
  const err = await llm.generate(req, 1).catch((e) => e);
  expect(err.kind).toBe("other");
  const rows = db.select().from(llmCalls).all();
  expect(rows.length).toBe(1);
  expect(rows[0]).toMatchObject({ ok: false, error: "other: bad gateway", rawResponse: null });
});

test("auth or rate_limit on the primary retries once on the fallback", async () => {
  for (const kind of ["auth", "rate_limit"] as const) {
    const db = openDb(":memory:");
    const claude = provider("claude-sdk", async () => { throw new LlmError(kind, "x"); });
    const or = provider("openrouter", async () => ({ a: 2 }));
    const llm = createLlm({ config, db, providers: { "claude-sdk": claude.p, openrouter: or.p } });
    const res = await llm.generate(req, 1);
    expect(res.provider).toBe("openrouter");
    expect(res.data).toEqual({ a: 2 });
    expect(or.models).toEqual(["or/strong"]);
    const rows = db.select().from(llmCalls).orderBy(llmCalls.id).all();
    expect(rows.map((r) => [r.provider, r.ok])).toEqual([["claude-sdk", false], ["openrouter", true]]);
    expect(res.callId).toBe(rows[1]!.id);
  }
});

test("invalid_output is asked again once in a fresh call, and both calls are logged", async () => {
  const db = openDb(":memory:");
  let calls = 0;
  const claude = provider("claude-sdk", async () => {
    if (++calls === 1) throw new LlmError("invalid_output", "fields missing");
    return { a: 3 };
  });
  const res = await createLlm({ config, db, providers: { "claude-sdk": claude.p } }).generate(req, 1);
  expect(res.data).toEqual({ a: 3 });
  const rows = db.select().from(llmCalls).orderBy(llmCalls.id).all();
  expect(rows.map((r) => r.ok)).toEqual([false, true]);
  expect(res.callId).toBe(rows[1]!.id);
});

test("invalid_output twice is rethrown: no third call and no fallback", async () => {
  const db = openDb(":memory:");
  const claude = provider("claude-sdk", async () => { throw new LlmError("invalid_output", "x"); });
  const or = provider("openrouter", async () => ({ a: 2 }));
  const llm = createLlm({ config, db, providers: { "claude-sdk": claude.p, openrouter: or.p } });
  const err = await llm.generate(req, 1).catch((e) => e);
  expect(err.kind).toBe("invalid_output");
  expect(claude.models.length).toBe(2);
  expect(or.models).toEqual([]);
});

test("a rate limit on the second attempt still falls back", async () => {
  const db = openDb(":memory:");
  let calls = 0;
  const claude = provider("claude-sdk", async () => { throw new LlmError(++calls === 1 ? "invalid_output" : "rate_limit", "x"); });
  const or = provider("openrouter", async () => ({ a: 2 }));
  const res = await createLlm({ config, db, providers: { "claude-sdk": claude.p, openrouter: or.p } }).generate(req, 1);
  expect(res.provider).toBe("openrouter");
  expect(claude.models.length).toBe(2);
});

test("a timeout is not asked again", async () => {
  const db = openDb(":memory:");
  const claude = provider("claude-sdk", async () => { throw new LlmError("timeout", "slow"); });
  await expect(createLlm({ config, db, providers: { "claude-sdk": claude.p } }).generate(req, 1)).rejects.toBeInstanceOf(LlmError);
  expect(claude.models.length).toBe(1);
});

test("a non-LlmError from a provider is wrapped as other", async () => {
  const db = openDb(":memory:");
  const claude = provider("claude-sdk", async () => { throw new TypeError("boom"); });
  const err = await createLlm({ config, db, providers: { "claude-sdk": claude.p } }).generate(req, 1).catch((e) => e);
  expect(err).toBeInstanceOf(LlmError);
  expect(err.kind).toBe("other");
});

test("a call exceeding timeoutMs → timeout, and the provider's signal is aborted", async () => {
  const db = openDb(":memory:");
  let aborted = false;
  const claude = provider("claude-sdk", (_m, signal) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); });
  }));
  const llm = createLlm({ config, db, providers: { "claude-sdk": claude.p }, timeoutMs: 20 });
  const err = await llm.generate(req, 1).catch((e) => e);
  expect(err.kind).toBe("timeout");
  expect(aborted).toBe(true);
  expect(db.select().from(llmCalls).all()[0]).toMatchObject({ ok: false });
});
