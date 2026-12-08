import { toJsonSchema } from "./json-schema";
import { LlmError, type LlmProvider, type LlmRequest, type ProviderResult } from "./types";

const URL = "https://openrouter.ai/api/v1/chat/completions";

type Completion = {
  model?: string;
  choices?: Array<{ message?: { content?: string | null } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
};

export function createOpenRouterProvider(opts: { apiKey: string; fetch?: typeof fetch }): LlmProvider {
  const fetchFn = opts.fetch ?? fetch;

  async function attempt<T>(req: LlmRequest<T>, model: string, signal: AbortSignal): Promise<ProviderResult<T>> {
    const res = await fetchFn(URL, {
      method: "POST",
      signal,
      headers: { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: req.user },
        ],
        response_format: {
          type: "json_schema",
          json_schema: { name: req.purpose.replace(/\W/g, "_"), strict: true, schema: toJsonSchema(req.schema) },
        },
        usage: { include: true },
        stream: false,
      }),
    });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 500);
      const kind = res.status === 401 || res.status === 403 ? "auth" : res.status === 429 ? "rate_limit" : "other";
      throw new LlmError(kind, `OpenRouter ${res.status}: ${text}`);
    }
    const body = (await res.json()) as Completion;
    const raw = body.choices?.[0]?.message?.content;
    if (!raw) throw new LlmError("invalid_output", "OpenRouter returned no content");
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new LlmError("invalid_output", `Response is not JSON: ${raw.slice(0, 200)}`);
    }
    const parsed = req.schema.safeParse(json);
    if (!parsed.success) throw new LlmError("invalid_output", `Response failed the schema: ${parsed.error.message}`);
    return {
      data: parsed.data,
      raw,
      model: body.model ?? model,
      usage: {
        inputTokens: body.usage?.prompt_tokens ?? null,
        outputTokens: body.usage?.completion_tokens ?? null,
        costUsd: body.usage?.cost ?? null,
      },
    };
  }

  return {
    name: "openrouter",
    async generate(req, model, signal) {
      try {
        return await attempt(req, model, signal);
      } catch (err) {
        // One retry, only when the model answered but the answer was unusable.
        if (err instanceof LlmError && err.kind === "invalid_output") return attempt(req, model, signal);
        throw err;
      }
    },
  };
}
