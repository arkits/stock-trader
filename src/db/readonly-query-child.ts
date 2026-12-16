import { Database } from "bun:sqlite";

// The child process of readonly-query.ts: one query from stdin, one JSON answer on stdout.

/** Rows stop here, so selecting many full prompts cannot build an answer too large to send. */
const MAX_CHARS = 5_000_000;

function run(a: { path: string; sql: string; limit: number }): { rows: unknown[]; truncated: boolean } | { error: string } {
  try {
    const db = new Database(a.path, { readonly: true });
    const rows: unknown[] = [];
    let chars = 0;
    for (const row of db.query(a.sql).iterate()) {
      chars += JSON.stringify(row).length;
      if (rows.length >= a.limit || chars > MAX_CHARS) return { rows, truncated: true };
      rows.push(row);
    }
    return { rows, truncated: false };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

await Bun.write(Bun.stdout, JSON.stringify(run(await Bun.stdin.json())));
