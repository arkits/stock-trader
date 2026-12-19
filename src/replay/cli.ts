import { parseArgs } from "node:util";
import { z } from "zod";
import { loadConfig } from "../config";
import { createLlm } from "../llm";
import type { Archive } from "./archive";
import { auditDrafts } from "./audit";
import { replayLedger } from "./ledger";
import { type Options, replay } from "./run";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    mode: { type: "string", default: "recorded" }, risk: { type: "string", default: "{}" },
    fill: { type: "string", default: "open" }, cooldown: { type: "string", default: "observe" },
    "exclude-analyst": { type: "boolean" }, "max-calls": { type: "string" },
    "slippage-bps": { type: "string", default: "0" }, "fee-bps": { type: "string", default: "0" },
  },
});
if (positionals.length !== 1) throw new Error("Usage: bun run replay FILE [--mode recorded|ledger|audit|momentum|fresh]");
const archive: Archive = await Bun.file(positionals[0]!).json();
const mode = z.enum(["ledger", "audit", "recorded", "momentum", "fresh"]).parse(values.mode);
if (mode === "audit") {
  console.log(JSON.stringify(auditDrafts(archive), null, 2));
} else if (mode === "ledger") {
  const report = replayLedger(archive);
  console.log(JSON.stringify(report, null, 2));
  if (report.difference !== 0) process.exitCode = 1;
} else {
  const policy: Options = mode === "fresh" ? {
    mode, maxCalls: Number(values["max-calls"]),
    model: (db, now) => {
      const config = loadConfig({
        ...process.env, APCA_API_KEY_ID: "unused", APCA_API_SECRET_KEY: "unused", MIRROR_ACCOUNTS: "", LLM_FALLBACK_PROVIDER: "",
      });
      return createLlm({ db, now, config, retryInvalid: false });
    },
  } : { mode };
  const report = await replay(archive, {
    ...policy, risk: z.record(z.string(), z.number()).parse(JSON.parse(values.risk!)),
    fill: z.enum(["open", "touch", "partial"]).parse(values.fill),
    cooldown: z.enum(["off", "observe", "enforce"]).parse(values.cooldown),
    excludeAnalyst: values["exclude-analyst"], slippageBps: Number(values["slippage-bps"]), feeBps: Number(values["fee-bps"]),
  });
  console.log(JSON.stringify(report, null, 2));
  if (Object.keys(report.divergences).length) {
    console.error("Historical answers were unavailable or incompatible. Treat this as an execution diagnostic. Check divergences before interpreting returns.");
  }
  if (mode === "fresh" && report.modelCalls && report.failedDrafts + report.failedReviews === report.modelCalls) {
    console.error("All fresh model calls failed. Check provider credentials and configuration.");
    process.exitCode = 1;
  }
}
