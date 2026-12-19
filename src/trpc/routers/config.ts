import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { createEventLog } from "../../log/events";
import {
  RISK_DEFAULTS, RISK_LIMITS, type RiskSettings, RiskSettingsError, getRisk, readRiskOverrides, saveRiskOverrides,
} from "../../risk/settings";
import { accountInput, accountOf } from "../account";
import { publicProcedure, router } from "../trpc";

const RiskOverridesInput = z.object(
  Object.fromEntries(Object.keys(RISK_DEFAULTS).map((k) => [k, z.number().optional()])) as Record<keyof RiskSettings, z.ZodOptional<z.ZodNumber>>
).strict();

export const configRouter = router({
  /**
   * The running configuration for the settings page. Built field by field, so a secret added to Config later
   * stays out unless someone adds it here on purpose. Risk limits are not here: they live in the database (`risk`).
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
      discovery: config.discovery,
      gotify: { url: config.gotify.url, configured: Boolean(config.gotify.url && config.gotify.token) },
      dashboardPasswordSet: config.dashboardPassword !== null,
    };
  }),

  /** The risk limits in force, the code defaults they fall back to, what the owner saved, and each field's allowed range. */
  risk: publicProcedure.input(z.object(accountInput).optional()).query(({ ctx, input }) => ({
    values: getRisk(accountOf(ctx, input?.account).db),
    defaults: RISK_DEFAULTS,
    overrides: readRiskOverrides(accountOf(ctx, input?.account).db),
    limits: RISK_LIMITS,
  })),

  /**
   * Replaces the saved risk overrides; a field left out follows its code default. Applies from the next run.
   * Invalid values are refused whole with BAD_REQUEST.
   */
  setRisk: publicProcedure.input(z.object({ ...accountInput, overrides: RiskOverridesInput })).mutation(({ ctx, input }) => {
    const { db, mirror } = accountOf(ctx, input.account);
    const before = getRisk(db);
    let overrides;
    try {
      overrides = saveRiskOverrides(db, input.overrides);
    } catch (err) {
      if (err instanceof RiskSettingsError) throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
      throw err;
    }
    const after = getRisk(db);
    const changes = Object.fromEntries(
      (Object.keys(after) as (keyof RiskSettings)[]).filter((k) => after[k] !== before[k]).map((k) => [k, { from: before[k], to: after[k] }])
    );
    if (Object.keys(changes).length) {
      createEventLog(db, null, { now: ctx.deps.now, account: mirror?.config.id }).emit({
        type: "settings.changed", level: "warn",
        message: `risk limits changed from the dashboard: ${Object.entries(changes).map(([k, c]) => `${k} ${c.from} → ${c.to}`).join(", ")}`,
        data: { key: "risk", changes },
      });
    }
    return { values: after, overrides };
  }),
});
