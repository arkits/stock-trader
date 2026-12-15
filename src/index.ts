import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { createEventLog } from "./log/events";
import { flushMonitoring, initMonitoring, reportError } from "./monitoring";
import { importRiskFromEnv } from "./risk/settings";
import { createShutdown } from "./shutdown";
import { basicAuth } from "./trpc/auth";
import { createFetchContext } from "./trpc/context";
import { createAppRouter } from "./trpc/routers";

// First, so a bad config or a failed start is reported too.
const monitoring = initMonitoring();
const config = loadConfig();
const bot = createApp(config);
const { runner } = bot;

// Risk limits live in the database. The first start after that move copies any RISK_* env values in, once, before
// the scheduler can run; after that RISK_* variables are ignored.
const importedRisk = importRiskFromEnv(bot.deps.db, process.env);
if (importedRisk && Object.keys(importedRisk).length) {
  createEventLog(bot.deps.db, null).emit({
    type: "settings.changed", message: `risk limits imported from RISK_* env: ${JSON.stringify(importedRisk)}`, data: { key: "risk", imported: importedRisk },
  });
}

const appRouter = createAppRouter();
const app = new Hono();

// Before every route, so the API and the dashboard files are both covered. /healthz is exempt inside the middleware.
app.use("*", basicAuth(config.dashboardPassword));
app.get("/healthz", (c) => c.json({ ok: true }));

// Hono turns a throwing route into a 500 on its own, so without this nothing would report it.
app.onError((err, c) => {
  console.error(JSON.stringify({ type: "http.error", path: c.req.path, message: err.message }));
  reportError(err, { type: "http.error", path: c.req.path });
  return c.text("Internal Server Error", 500);
});

app.all("/trpc/*", (c) =>
  fetchRequestHandler({
    endpoint: "/trpc",
    req: c.req.raw,
    router: appRouter,
    createContext: createFetchContext(bot),
    onError: ({ path, error }) => {
      if (error.code !== "INTERNAL_SERVER_ERROR") return;
      console.error(JSON.stringify({ type: "api.error", path, message: error.message }));
      reportError(error.cause ?? error, { type: "api.error", path: path ?? "unknown" });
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
    monitoring,
  })
);

const shutdown = createShutdown({ runner, exit: (code) => void flushMonitoring().finally(() => process.exit(code)) });
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
