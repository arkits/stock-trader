import type { FetchCreateContextFnOptions } from "@trpc/server/adapters/fetch";

// Filled in by the API task; the shell only needs a context type to mount tRPC.
export type Context = Record<string, never>;

export function createFetchContext(ctx: Context) {
  return function (_opts: FetchCreateContextFnOptions): Context {
    return ctx;
  };
}
