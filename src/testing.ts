import type { Db } from "./db";
import { events } from "./db/schema";
import { type Config, loadConfig } from "./config";

/** A valid Config for tests. Pass env overrides as strings, exactly as the process would see them. */
export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({ APCA_API_KEY_ID: "k", APCA_API_SECRET_KEY: "s", CLAUDE_CODE_OAUTH_TOKEN: "t", ...env });
}

/** Resolves once pending promise callbacks have run. */
export const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Every event written so far, in insertion order. */
export const eventsOf = (db: Db) => db.select().from(events).orderBy(events.id).all();
