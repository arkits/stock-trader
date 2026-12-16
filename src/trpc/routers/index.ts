import { router } from "../trpc";
import { configRouter } from "./config";
import { dbRouter } from "./db";
import { logRouter } from "./log";
import { portfolioRouter } from "./portfolio";
import { runsRouter } from "./runs";
import { statusRouter } from "./status";
import { thesesRouter } from "./theses";

export function createAppRouter() {
  return router({
    status: statusRouter,
    portfolio: portfolioRouter,
    theses: thesesRouter,
    runs: runsRouter,
    log: logRouter,
    db: dbRouter,
    config: configRouter,
  });
}

export type AppRouter = ReturnType<typeof createAppRouter>;
