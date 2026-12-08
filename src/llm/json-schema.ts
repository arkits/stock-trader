import { z } from "zod";

/** JSON Schema draft-07, the dialect both OpenRouter strict mode and the Agent SDK validate against. */
export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { target: "draft-7" }) as Record<string, unknown>;
  return rest;
}
