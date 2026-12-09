import { tmpdir } from "node:os";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { toJsonSchema } from "./json-schema";
import { LlmError, type LlmProvider } from "./types";

type QueryFn = (args: { prompt: string; options: Record<string, unknown> }) => AsyncIterable<unknown>;

type ResultMessage = {
  type: "result";
  subtype: string;
  is_error?: boolean;
  api_error_status?: number | null;
  structured_output?: unknown;
  errors?: string[];
  result?: string;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };
  modelUsage?: Record<string, unknown>;
};

const isResult = (m: unknown): m is ResultMessage =>
  typeof m === "object" && m !== null && (m as { type?: unknown }).type === "result";

/**
 * Single-shot, tool-less structured call through the Claude Agent SDK.
 * Authenticates with CLAUDE_CODE_OAUTH_TOKEN (a Claude subscription) from the process environment.
 */
export function createClaudeSdkProvider(opts: { query?: QueryFn } = {}): LlmProvider {
  const query = opts.query ?? (sdkQuery as unknown as QueryFn);
  return {
    name: "claude-sdk",
    async generate(req, model, signal) {
      const abortController = new AbortController();
      if (signal.aborted) abortController.abort();
      else signal.addEventListener("abort", () => abortController.abort(), { once: true });

      let result: ResultMessage | null = null;
      let thrown: unknown = null;
      try {
        for await (const message of query({
          prompt: req.user,
          options: {
            model,
            systemPrompt: req.system,
            outputFormat: { type: "json_schema", schema: toJsonSchema(req.schema) },
            tools: [],
            settingSources: [],
            persistSession: false,
            strictMcpConfig: true,
            // A clean answer takes 2 turns (thinking, then the StructuredOutput call) and every schema retry adds one.
            // At 4, Haiku got a single retry and sometimes ran out (error_max_turns). Extra turns cost nothing unless used.
            maxTurns: 8,
            cwd: tmpdir(),
            env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
            abortController,
          },
        })) {
          if (isResult(message)) result = message;
        }
      } catch (err) {
        // An error result is followed by a throw; the result message carries the useful detail.
        thrown = err;
      }

      if (!result) {
        throw new LlmError("other", `Claude SDK ended without a result: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
      }
      const detail = result.errors?.join("; ") || result.result || result.subtype;
      if (result.subtype === "error_max_structured_output_retries") {
        throw new LlmError("invalid_output", `No valid structured output: ${detail}`);
      }
      if (result.is_error || result.subtype !== "success") {
        const status = result.api_error_status;
        const kind = status === 401 || status === 403 ? "auth" : status === 429 ? "rate_limit" : "other";
        throw new LlmError(kind, `Claude SDK error (${status ?? result.subtype}): ${detail}`);
      }
      if (result.structured_output === undefined || result.structured_output === null) {
        throw new LlmError("invalid_output", "Claude SDK returned success without structured_output");
      }
      const parsed = req.schema.safeParse(result.structured_output);
      if (!parsed.success) throw new LlmError("invalid_output", `Response failed the schema: ${parsed.error.message}`);
      return {
        data: parsed.data,
        raw: JSON.stringify(result.structured_output),
        // modelUsage also lists helper models the SDK ran on the side; report the one this call asked for.
        model: Object.keys(result.modelUsage ?? {}).find((name) => name.startsWith(model)) ?? model,
        usage: {
          inputTokens: result.usage
            ? (result.usage.input_tokens ?? 0) + (result.usage.cache_creation_input_tokens ?? 0) + (result.usage.cache_read_input_tokens ?? 0)
            : null,
          outputTokens: result.usage?.output_tokens ?? null,
          costUsd: result.total_cost_usd ?? null,
        },
      };
    },
  };
}
