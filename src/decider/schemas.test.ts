import { expect, test } from "bun:test";
import { toJsonSchema } from "../llm/json-schema";
import { DraftSchema, ReviewSchema, TriageSchema } from "./schemas";

/** Collects a problem for every object node that does not require all of its properties. */
function problems(node: unknown, path: string, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((child, i) => problems(child, `${path}[${i}]`, out));
  else if (node && typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if (obj.properties && typeof obj.properties === "object") {
      const keys = Object.keys(obj.properties as object).sort();
      const required = [...((obj.required as string[] | undefined) ?? [])].sort();
      if (JSON.stringify(keys) !== JSON.stringify(required)) out.push(`${path}: required ${required} != properties ${keys}`);
      if (obj.additionalProperties !== false) out.push(`${path}: additionalProperties is not false`);
    }
    for (const [key, child] of Object.entries(obj)) problems(child, `${path}.${key}`, out);
  }
  return out;
}

test("every schema converts to draft-07 with all keys required", () => {
  for (const [name, schema] of Object.entries({ TriageSchema, DraftSchema, ReviewSchema })) {
    const json = toJsonSchema(schema) as Record<string, unknown>;
    expect(json.type).toBe("object");
    expect(problems(json, name)).toEqual([]);
  }
});

test("a pass draft and a keep review parse with nulls", () => {
  expect(DraftSchema.parse({ bearCase: "b", decision: "pass", reason: "noise", thesis: null, enterNow: false, swapFor: null }).thesis).toBeNull();
  expect(
    ReviewSchema.parse({ verdict: "keep", action: "none", trimFraction: null, swapFor: null, whatChanged: "", reason: "", confidence: 0.5, revision: null }).revision
  ).toBeNull();
  expect(() => ReviewSchema.parse({ verdict: "keep", action: "none", whatChanged: "", reason: "", confidence: 0.5 })).toThrow();
});
