import type { Config, ProviderName } from "../config";
import type { Db } from "../db";
import { llmCalls } from "../db/schema";
import type { Now } from "../log/events";
import { traceModelCall } from "../monitoring";
import { createClaudeSdkProvider } from "./claude-sdk";
import { createOpenRouterProvider } from "./openrouter";
import { LlmError, type Llm, type LlmProvider, type LlmRequest, type LlmResult } from "./types";

export * from "./types";

const DEFAULT_TIMEOUT_MS = 90_000;

function buildProvider(name: ProviderName, config: Config): LlmProvider {
  if (name === "openrouter") {
    if (!config.llm.openRouterApiKey) throw new Error("OpenRouter provider requested without OPENROUTER_API_KEY");
    return createOpenRouterProvider({ apiKey: config.llm.openRouterApiKey });
  }
  return createClaudeSdkProvider();
}

/**
 * The only path to a model: picks the tier's model, enforces a timeout, stores every call, asks again once when an
 * answer does not fit the schema, and falls back once.
 */
export function createLlm(deps: {
  config: Config;
  db: Db;
  providers?: Partial<Record<ProviderName, LlmProvider>>;
  now?: Now;
  timeoutMs?: number;
  retryInvalid?: boolean;
}): Llm {
  const { config, db } = deps;
  const now = deps.now ?? (() => new Date());
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cache: Partial<Record<ProviderName, LlmProvider>> = { ...deps.providers };
  const providerFor = (name: ProviderName) => (cache[name] ??= buildProvider(name, config));

  async function callOnce<T>(name: ProviderName, req: LlmRequest<T>, runId: number | null): Promise<LlmResult<T>> {
    const models = config.llm.models[name];
    if (!models) throw new LlmError("other", `No models configured for provider ${name}`);
    const model = models[req.tier];
    const started = Date.now();
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const base = {
      runId,
      ts: now().toISOString(),
      provider: name,
      tier: req.tier,
      purpose: req.purpose,
      symbol: req.symbol ?? null,
      thesisId: req.thesisId ?? null,
      systemPrompt: req.system,
      userPrompt: req.user,
    };

    try {
      const timeout = new Promise<never>((_, reject) =>
        controller.signal.addEventListener("abort", () => reject(new LlmError("timeout", `No answer in ${timeoutMs} ms`)), { once: true })
      );
      const res = await traceModelCall(
        { provider: name, model, purpose: req.purpose, tier: req.tier, symbol: req.symbol ?? null },
        () => Promise.race([providerFor(name).generate(req, model, controller.signal), timeout])
      );
      const latencyMs = Date.now() - started;
      const row = db
        .insert(llmCalls)
        .values({
          ...base,
          model: res.model,
          rawResponse: res.raw,
          parsed: res.data,
          ok: true,
          inputTokens: res.usage.inputTokens,
          outputTokens: res.usage.outputTokens,
          costUsd: res.usage.costUsd,
          latencyMs,
        })
        .returning({ id: llmCalls.id })
        .get();
      return { ...res, latencyMs, callId: row.id, provider: name };
    } catch (err) {
      const error = timedOut
        ? new LlmError("timeout", `No answer in ${timeoutMs} ms`)
        : err instanceof LlmError
          ? err
          : new LlmError("other", err instanceof Error ? err.message : String(err));
      db.insert(llmCalls)
        .values({ ...base, model, ok: false, error: `${error.kind}: ${error.message}`, latencyMs: Date.now() - started })
        .run();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Haiku sometimes ends a text field with a markup tag, so the fields after it land inside that text and go missing.
   * Retries within the session see the bad answer and repeat it, however many turns they get. A new call does not.
   */
  async function callWithFreshRetry<T>(name: ProviderName, req: LlmRequest<T>, runId: number | null): Promise<LlmResult<T>> {
    try {
      return await callOnce(name, req, runId);
    } catch (err) {
      if (deps.retryInvalid !== false && err instanceof LlmError && err.kind === "invalid_output") return callOnce(name, req, runId);
      throw err;
    }
  }

  return {
    async generate(req, runId) {
      try {
        return await callWithFreshRetry(config.llm.provider, req, runId);
      } catch (err) {
        const fallback = config.llm.fallbackProvider;
        if (fallback && err instanceof LlmError && (err.kind === "auth" || err.kind === "rate_limit")) {
          return callWithFreshRetry(fallback, req, runId);
        }
        throw err;
      }
    },
  };
}
