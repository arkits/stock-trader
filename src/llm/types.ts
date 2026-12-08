import type { z } from "zod";
import type { ProviderName } from "../config";

export type Tier = "cheap" | "strong";
export type Purpose = "triage" | "thesis.review" | "thesis.draft" | "postmortem";

export type LlmRequest<T> = {
  tier: Tier;
  purpose: Purpose;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  symbol?: string;
  thesisId?: number;
};

export type LlmUsage = { inputTokens: number | null; outputTokens: number | null; costUsd: number | null };
export type ProviderResult<T> = { data: T; raw: string; model: string; usage: LlmUsage };
export type LlmResult<T> = ProviderResult<T> & { latencyMs: number; callId: number; provider: ProviderName };

export type LlmErrorKind = "auth" | "rate_limit" | "invalid_output" | "timeout" | "other";

export class LlmError extends Error {
  constructor(
    public kind: LlmErrorKind,
    message: string
  ) {
    super(message);
    this.name = "LlmError";
  }
}

export interface LlmProvider {
  name: ProviderName;
  generate<T>(req: LlmRequest<T>, model: string, signal: AbortSignal): Promise<ProviderResult<T>>;
}

export interface Llm {
  generate<T>(req: LlmRequest<T>, runId: number | null): Promise<LlmResult<T>>;
}
