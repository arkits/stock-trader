import { expect, test } from "bun:test";
import { Hono } from "hono";
import { basicAuth } from "./auth";

function server(password: string | null) {
  const app = new Hono();
  app.use("*", basicAuth(password));
  app.get("/healthz", (c) => c.json({ ok: true }));
  app.get("/trpc/status.get", (c) => c.json({ secret: "data" }));
  app.get("/", (c) => c.text("dashboard"));
  const get = (path: string, authorization?: string) => app.request(path, { headers: authorization ? { authorization } : {} });
  return { get };
}
const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

test("auth: no password set → 200; wrong password → 401 with WWW-Authenticate; right password → 200; /healthz → 200 without credentials", async () => {
  const open = server(null);
  expect((await open.get("/trpc/status.get")).status).toBe(200);

  const locked = server("hunter2");
  for (const path of ["/", "/trpc/status.get"]) {
    const missing = await locked.get(path);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe('Basic realm="stock-trader", charset="UTF-8"');
    expect(await missing.text()).not.toContain("data");
    expect((await locked.get(path, basic("me", "wrong"))).status).toBe(401);
    expect((await locked.get(path, basic("me", "hunter2"))).status).toBe(200);
    expect((await locked.get(path, basic("anyone-else", "hunter2"))).status).toBe(200);
  }
  expect((await locked.get("/healthz")).status).toBe(200);
});

test("auth: malformed, non-basic and near-miss credentials are refused", async () => {
  const locked = server("hunter2");
  const refused = async (authorization: string) => expect((await locked.get("/", authorization)).status).toBe(401);
  await refused("Bearer hunter2");
  await refused("Basic");
  await refused("Basic !!!not-base64!!!");
  await refused(`Basic ${Buffer.from("no-colon").toString("base64")}`);
  await refused(basic("hunter2", ""));
  await refused(basic("me", "hunter"));
  await refused(basic("me", "hunter22"));
  await refused(basic("me", "HUNTER2"));
});

test("auth: a password containing colons and non-ASCII characters works", async () => {
  const locked = server("pä:ss:wörd");
  expect((await locked.get("/", basic("me", "pä:ss:wörd"))).status).toBe(200);
  expect((await locked.get("/", basic("me", "pä"))).status).toBe(401);
});

test("auth: /healthz is exempt only as an exact path", async () => {
  const locked = server("hunter2");
  expect((await locked.get("/healthz/../trpc/status.get")).status).not.toBe(200);
  expect((await locked.get("/healthzz")).status).toBe(401);
});
