// One manual run against the paper account with orders forced off. Prints the run's events as they were logged.
// Dry run makes it read-only at the broker: no orders, no cancels. It writes to the local database (DATA_DIR) and
// makes real model calls.
//   bun run scripts/tick.ts
import { eq } from "drizzle-orm";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { events, runs } from "../src/db/schema";

const config = { ...loadConfig(), dryRun: true };
const { deps, runner } = createApp(config);

const runId = await runner.runManual();
await runner.idle();

const run = deps.db.select().from(runs).where(eq(runs.id, runId)).get();
const logged = deps.db.select().from(events).where(eq(events.runId, runId)).orderBy(events.id).all();
const byType: Record<string, number> = {};
for (const e of logged) byType[e.type] = (byType[e.type] ?? 0) + 1;
console.log("\n" + JSON.stringify({ runId, status: run?.status, error: run?.error, summary: run?.summary, events: byType }, null, 2));
process.exit(run?.status === "failed" ? 1 : 0);
