import type { FetchCreateContextFnOptions } from "@trpc/server/adapters/fetch";
import type { App } from "../app";

/** Every procedure gets the whole app: its dependencies and the runner. */
export type Context = App;

export function createFetchContext(ctx: Context) {
  return function (_opts: FetchCreateContextFnOptions): Context {
    return ctx;
  };
}
