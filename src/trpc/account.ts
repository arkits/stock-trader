import { join } from "node:path";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { TradingClient } from "../alpaca/types";
import type { Db } from "../db";
import { type MirrorAccount, mirrorDbFile } from "../mirror/account";
import type { Context } from "./context";

/** Which account a call is about. Left out, or `main`: the paper account that makes the decisions. */
export const accountInput = { account: z.string().optional() };

export function accountOf(ctx: Context, id?: string): { db: Db; trading: TradingClient; dbFile: string; mirror: MirrorAccount | null } {
  const { deps } = ctx;
  if (id === undefined || id === "main") return { db: deps.db, trading: deps.trading, dbFile: join(deps.config.dataDir, "trader.db"), mirror: null };
  const mirror = deps.mirrors.find((m) => m.config.id === id);
  if (!mirror) throw new TRPCError({ code: "NOT_FOUND", message: `no account "${id}"` });
  return { db: mirror.db, trading: mirror.trading, dbFile: mirrorDbFile(deps.config.dataDir, id), mirror };
}
