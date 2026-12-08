import { router } from "../trpc";

export function createAppRouter() {
  return router({});
}

export type AppRouter = ReturnType<typeof createAppRouter>;
