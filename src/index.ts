import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { createShutdown } from "./shutdown";
import { basicAuth } from "./trpc/auth";
import { createFetchContext } from "./trpc/context";
import { createAppRouter } from "./trpc/routers";

const config = loadConfig();
const bot = createApp(config);
const { runner } = bot;

const appRouter = createAppRouter();
const app = new Hono();

// Before every route, so the API and the dashboard files are both covered. /healthz is exempt inside the middleware.
app.use("*", basicAuth(config.dashboardPassword));
app.get("/healthz", (c) => c.json({ ok: true }));

app.all("/trpc/*", (c) =>
  fetchRequestHandler({
    endpoint: "/trpc",
    req: c.req.raw,
    router: appRouter,
    createContext: createFetchContext(bot),
    onError: ({ path, error }) => {
      if (error.code === "INTERNAL_SERVER_ERROR") console.error(JSON.stringify({ type: "api.error", path, message: error.message }));
    },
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

const shutdown = createShutdown({ runner, exit: (code) => process.exit(code) });
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
