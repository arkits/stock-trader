import { createTRPCReact } from "@trpc/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../src/trpc/routers";

export const trpc = createTRPCReact<AppRouter>();
export type Api = inferRouterOutputs<AppRouter>;
