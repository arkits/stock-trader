// One real cheap-tier call through the configured provider. Proves auth, structured output and that no tools leak in.
import { z } from "zod";
import { loadConfig } from "../src/config";
import { openDb } from "../src/db";
import { createLlm } from "../src/llm";

const config = loadConfig();
const llm = createLlm({ config, db: openDb(":memory:") });
const res = await llm.generate(
  {
    tier: "cheap",
    purpose: "triage",
    system: "You are a connectivity check. Answer exactly as asked.",
    user: "Set ok to true. List the names of every tool available to you; an empty list if none.",
    schema: z.object({ ok: z.boolean(), tools: z.array(z.string()) }),
  },
  null
);
console.log(JSON.stringify({ provider: res.provider, model: res.model, data: res.data, latencyMs: res.latencyMs, usage: res.usage }));
