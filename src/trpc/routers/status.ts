import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { AlpacaError } from "../../alpaca/types";
import { getSetting, setSetting } from "../../db/settings";
import { createEventLog } from "../../log/events";
import { isRealMoney } from "../../mirror/account";
import { accountInput, accountOf } from "../account";
import { publicProcedure, router } from "../trpc";

export const statusRouter = router({
  get: publicProcedure.query(async ({ ctx }) => {
    const { deps, runner } = ctx;
    const { config } = deps;
    // The dashboard polls this, so a broker outage must not take the whole status strip down with it.
    const marketOpen = await deps.trading.getClock().then((clock) => clock.isOpen, () => null);
    const size = deps.db.$client
      .query<{ size: number }, []>("select page_count * page_size as size from pragma_page_count(), pragma_page_size()")
      .get();
    return {
      ...runner.status(),
      tradingEnabled: getSetting(deps.db, "trading_enabled") !== "false",
      dryRun: config.dryRun,
      provider: config.llm.provider,
      models: config.llm.models[config.llm.provider],
      marketOpen,
      dbSizeBytes: size?.size ?? 0,
      /** Accounts that follow this one. Never their keys. */
      mirrors: deps.mirrors.map(({ config: m, db }) => ({
        id: m.id, mode: m.mode, realMoney: isRealMoney(m), allocationUsd: m.allocationUsd,
        tradingEnabled: getSetting(db, "trading_enabled") === "true", failing: getSetting(db, "failing") === "true",
      })),
    };
  }),

  /**
   * One account's kill switch. Off: runs still happen and log what they would do, but no order of any kind is sent there.
   * A mirror can be switched on only in mode `on`, so a switch flipped earlier never starts trading by a config change alone.
   */
  setTradingEnabled: publicProcedure.input(z.object({ ...accountInput, enabled: z.boolean() })).mutation(({ ctx, input }) => {
    const value = String(input.enabled);
    const { db, mirror } = accountOf(ctx, input.account);
    if (mirror && input.enabled && mirror.config.mode !== "on") {
      throw new TRPCError({ code: "BAD_REQUEST", message: `the ${mirror.config.id} account is in ${mirror.config.mode} mode; set its MODE to on first` });
    }
    setSetting(db, "trading_enabled", value);
    createEventLog(db, null, { now: ctx.deps.now, account: mirror?.config.id }).emit({
      type: "settings.changed", level: input.enabled ? "info" : "warn",
      message: `trading ${input.enabled ? "enabled" : "disabled"} from the dashboard`, data: { key: "trading_enabled", value },
    });
    return { tradingEnabled: input.enabled };
  }),

  runNow: publicProcedure.mutation(async ({ ctx }) => {
    try {
      return { runId: await ctx.runner.runManual() };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new TRPCError({ code: err instanceof AlpacaError ? "SERVICE_UNAVAILABLE" : "CONFLICT", message, cause: err });
    }
  }),
});
