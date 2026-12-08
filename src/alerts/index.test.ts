import { expect, test } from "bun:test";
import { createAlerts } from "./index";

function stub(impl: () => Promise<Response> = async () => new Response("{}", { status: 200 })) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return impl();
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

test("no-op when gotify is not configured", async () => {
  const { calls, fetchFn } = stub();
  await createAlerts({ url: null, token: null }, fetchFn).send("t", "m");
  expect(calls.length).toBe(0);
});

test("posts title, message, priority to <url>/message?token=<token>", async () => {
  const { calls, fetchFn } = stub();
  await createAlerts({ url: "https://gotify.example/", token: "tok en" }, fetchFn).send("Run failed", "boom", 8);
  expect(calls[0]!.url).toBe("https://gotify.example/message?token=tok%20en");
  expect(calls[0]!.init.method).toBe("POST");
  expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ title: "Run failed", message: "boom", priority: 8 });
});

test("priority defaults to 5", async () => {
  const { calls, fetchFn } = stub();
  await createAlerts({ url: "https://g", token: "t" }, fetchFn).send("a", "b");
  expect(JSON.parse(calls[0]!.init.body as string).priority).toBe(5);
});

test("swallows fetch errors and non-2xx responses", async () => {
  const errors: string[] = [];
  const thrown = stub(async () => {
    throw new Error("network down");
  });
  await createAlerts({ url: "https://g", token: "t" }, thrown.fetchFn, (m) => errors.push(m)).send("a", "b");
  const bad = stub(async () => new Response("nope", { status: 500 }));
  await createAlerts({ url: "https://g", token: "t" }, bad.fetchFn, (m) => errors.push(m)).send("a", "b");
  expect(errors.length).toBe(2);
});
