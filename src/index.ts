import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { createFetchContext } from "./trpc/context";
import { createAppRouter } from "./trpc/routers";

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
    rewriteRequestPath: (path) =>
      path === "/" || !path.includes(".") ? "/index.html" : path,
  })
);

const port = Number(process.env.PORT ?? 4108);
const hostname = process.env.HOSTNAME ?? "0.0.0.0";
console.log(`Server listening on http://localhost:${port}`);

Bun.serve({ port, hostname, fetch: app.fetch });
