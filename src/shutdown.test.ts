import { expect, test } from "bun:test";
import { createShutdown } from "./shutdown";

function fakeRunner() {
  let finish: () => void = () => {};
  const running = new Promise<void>((resolve) => (finish = resolve));
  const calls: string[] = [];
  return { calls, finish, runner: { stop: () => void calls.push("stop"), idle: () => running.then(() => void calls.push("idle")) } };
}

test("on SIGTERM the scheduler stops and the process exits once the run under way has finished", async () => {
  const f = fakeRunner();
  const exits: number[] = [];
  const shutdown = createShutdown({ runner: f.runner, exit: (code) => void exits.push(code), timeoutMs: 1000, log: () => {} });
  const done = shutdown();
  await Bun.sleep(5);
  expect(f.calls).toEqual(["stop"]);
  expect(exits).toEqual([]); // still waiting for the run
  f.finish();
  await done;
  expect(f.calls).toEqual(["stop", "idle"]);
  expect(exits).toEqual([0]);
});

test("a run that will not finish in time is abandoned at the timeout", async () => {
  const f = fakeRunner();
  const exits: number[] = [];
  await createShutdown({ runner: f.runner, exit: (code) => void exits.push(code), timeoutMs: 10, log: () => {} })();
  expect(exits).toEqual([1]);
});

test("a second signal does not start a second shutdown", async () => {
  const f = fakeRunner();
  const exits: number[] = [];
  const shutdown = createShutdown({ runner: f.runner, exit: (code) => void exits.push(code), timeoutMs: 1000, log: () => {} });
  const first = shutdown();
  const second = shutdown();
  f.finish();
  await Promise.all([first, second]);
  expect(f.calls).toEqual(["stop", "idle"]);
  expect(exits).toEqual([0]);
});
