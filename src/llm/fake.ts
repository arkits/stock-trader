import type { Llm, LlmRequest } from "./types";

/** Test double: `handler` returns the parsed answer for a request, or throws (usually an LlmError). */
export function createFakeLlm(
  handler: (req: LlmRequest<unknown>) => unknown
): Llm & { calls: LlmRequest<unknown>[] } {
  const calls: LlmRequest<unknown>[] = [];
  let callId = 0;
  return {
    calls,
    async generate(req) {
      calls.push(req as LlmRequest<unknown>);
      const data = req.schema.parse(await handler(req as LlmRequest<unknown>));
      return {
        data,
        raw: JSON.stringify(data),
        model: `fake-${req.tier}`,
        usage: { inputTokens: null, outputTokens: null, costUsd: null },
        latencyMs: 0,
        callId: ++callId,
        provider: "claude-sdk",
      };
    },
  };
}
