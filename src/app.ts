import { join } from "node:path";
import { createAlerts } from "./alerts";
import { createMarketDataClient } from "./alpaca/market-data";
import { createNewsClient } from "./alpaca/news";
import { createTradingClient } from "./alpaca/trading";
import type { Config } from "./config";
import { openDb } from "./db";
import { createPipelineDecider } from "./decider/pipeline-decider";
import { createLlm } from "./llm";
import { type AppDeps, createRunHandler } from "./pipeline/run";
import { createMirrors } from "./mirror/account";
import { createRunner } from "./scheduler/runner";
import { createNasdaqSectorSource } from "./sectors";

export type { AppDeps } from "./pipeline/run";
export type App = { deps: AppDeps; runner: ReturnType<typeof createRunner> };

/** Builds the whole bot from config. Tests pass fakes through `overrides`; production passes none. */
export function createApp(config: Config, overrides: Partial<AppDeps> = {}): App {
  const db = overrides.db ?? openDb(join(config.dataDir, "trader.db"));
  const now = overrides.now ?? (() => new Date());
  const llm = overrides.llm ?? createLlm({ config, db, now });
  const alerts = overrides.alerts ?? createAlerts(config.gotify);
  const deps: AppDeps = {
    config,
    db,
    trading: overrides.trading ?? createTradingClient(config.alpaca),
    marketData: overrides.marketData ?? createMarketDataClient(config.alpaca, fetch, now),
    news: overrides.news ?? createNewsClient(config.alpaca),
    llm,
    alerts,
    mirrors: overrides.mirrors ?? createMirrors(config, alerts, now),
    sectors: overrides.sectors ?? createNasdaqSectorSource(),
    deciderFor: overrides.deciderFor ?? ((log) => createPipelineDecider({ db, llm, log, cooldown: config.draftCooldown })),
    now,
    sleep: overrides.sleep,
  };
  const runner = createRunner({
    db, trading: deps.trading, config, handler: createRunHandler(deps), alerts: deps.alerts, now,
  });
  return { deps, runner };
}
