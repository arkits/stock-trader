import { z } from "zod";

// Every key is required and optional values are nullable: OpenRouter's strict mode rejects schemas with optional keys.

const Horizon = z.enum(["intraday", "days", "weeks", "months"]);

export const ThesisDraftFields = z.object({
  catalyst: z.string(),
  rationale: z.string(),
  horizon: Horizon,
  reviewBy: z.string(),
  entryMaxPrice: z.number(),
  targetPrice: z.number(),
  stopPrice: z.number(),
  invalidation: z.array(z.string()),
  confidence: z.number(),
});

export const TriageSchema = z.object({
  items: z.array(
    z.object({
      symbol: z.string(),
      sameCompany: z.boolean(),
      pick: z.boolean(),
      material: z.boolean(),
      direction: z.enum(["bullish", "bearish", "unclear"]),
      novelty: z.enum(["new", "rehash"]),
      reason: z.string(),
    })
  ),
});

export const DraftSchema = z.object({
  // First, so the model argues against the trade before it decides.
  bearCase: z.string(),
  decision: z.enum(["thesis", "pass"]),
  reason: z.string(),
  thesis: ThesisDraftFields.nullable(),
  enterNow: z.boolean(),
  /** The held symbol to sell to make room, or null. */
  swapFor: z.string().nullable(),
});

export const ReviewSchema = z.object({
  verdict: z.enum(["keep", "revise", "retire"]),
  action: z.enum(["none", "enter", "add", "trim", "exit"]),
  trimFraction: z.number().nullable(),
  swapFor: z.string().nullable(),
  whatChanged: z.string(),
  reason: z.string(),
  confidence: z.number(),
  revision: z
    .object({
      rationale: z.string().nullable(),
      horizon: Horizon.nullable(),
      reviewBy: z.string().nullable(),
      entryMaxPrice: z.number().nullable(),
      targetPrice: z.number().nullable(),
      stopPrice: z.number().nullable(),
      invalidation: z.array(z.string()).nullable(),
      confidence: z.number().nullable(),
    })
    .nullable(),
});

export const PostmortemSchema = z.object({
  expected: z.string(),
  happened: z.string(),
  lesson: z.string(),
});

export type Triage = z.infer<typeof TriageSchema>;
export type Draft = z.infer<typeof DraftSchema>;
export type Review = z.infer<typeof ReviewSchema>;
export type Postmortem = z.infer<typeof PostmortemSchema>;
