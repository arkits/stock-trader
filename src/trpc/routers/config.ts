import { publicProcedure, router } from "../trpc";

export const configRouter = router({
  /**
   * The running configuration for the settings page. Built field by field, so a secret added to Config later
   * stays out unless someone adds it here on purpose.
   */
  get: publicProcedure.query(({ ctx }) => {
    const { config } = ctx.deps;
    return {
      alpaca: { baseUrl: config.alpaca.baseUrl },
      dataDir: config.dataDir,
      port: config.port,
      loopIntervalMinutes: config.loopIntervalMinutes,
      tickOffsetMinutes: config.tickOffsetMinutes,
      dryRun: config.dryRun,
      llm: { provider: config.llm.provider, fallbackProvider: config.llm.fallbackProvider, models: config.llm.models },
      risk: config.risk,
      discovery: config.discovery,
      gotify: { url: config.gotify.url, configured: Boolean(config.gotify.url && config.gotify.token) },
      dashboardPasswordSet: config.dashboardPassword !== null,
    };
  }),
});
