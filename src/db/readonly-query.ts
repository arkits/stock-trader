import { join } from "node:path";

export const QUERY_TIMEOUT_MS = 5_000;

export type QueryResult = { rows: Record<string, unknown>[]; truncated: boolean };

/** The query itself was refused or failed: the caller's mistake, not the server's. */
export class QueryError extends Error {
  override name = "QueryError";
}

/**
 * Runs one read-only SQL statement against the database file, in a child process. SQLite calls block the whole process,
 * so a slow query run here would stall trading; a child can simply be killed. The child opens the file read-only and
 * gets none of the bot's environment, so it never holds a key.
 */
export async function readonlyQuery(path: string, sql: string, limit: number, timeoutMs = QUERY_TIMEOUT_MS): Promise<QueryResult> {
  // Read-only mode does not stop VACUUM INTO (which writes a new file) or ATTACH, so only statements that read are let in.
  if (!/^\s*(select|with|explain)\b/i.test(sql)) throw new QueryError("only SELECT, WITH and EXPLAIN statements are allowed");
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "readonly-query-child.ts")], {
    stdin: new Blob([JSON.stringify({ path, sql, limit })]), stdout: "pipe", stderr: "pipe", env: {},
    timeout: timeoutMs, killSignal: "SIGKILL",
  });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (child.signalCode === "SIGKILL") throw new QueryError(`the query was stopped after ${timeoutMs} ms`);
  if (child.exitCode !== 0) throw new Error(`query process exited with ${child.exitCode}: ${err.slice(0, 500)}`);
  const answer = JSON.parse(out) as QueryResult | { error: string };
  if ("error" in answer) throw new QueryError(answer.error);
  return answer;
}
