import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { createFetchContext } from "./trpc/context";
import { createAppRouter } from "./trpc/routers";

const config = loadConfig();
const { runner } = createApp(config);

const appRouter = createAppRouter();
const app = new Hono();

app.get("/healthz", (c) => c.json({ ok: true }));

app.all("/trpc/*", (c) =>
  fetchRequestHandler({
    endpoint: "/trpc",
    req: c.req.raw,
    router: appRouter,
    createContext: createFetchContext({}),
  })
);

app.use(
  "/*",
  serveStatic({
    root: "./dashboard/dist",
    rewriteRequestPath: (path) => (path === "/" || !path.includes(".") ? "/index.html" : path),
  })
);

runner.start();
Bun.serve({ port: config.port, hostname: process.env.HOSTNAME ?? "0.0.0.0", fetch: app.fetch });
console.log(
  JSON.stringify({
    type: "server.started", port: config.port, provider: config.llm.provider, dryRun: config.dryRun, intervalMinutes: config.loopIntervalMinutes,
  })
);

const shutdown = () => {
  runner.stop();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
