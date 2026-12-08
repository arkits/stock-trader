import { expect, test } from "bun:test";
import { createFakeAlpaca } from "../alpaca/fake";
import { AlpacaError } from "../alpaca/types";
import { createUniverse } from "./universe";

const asset = (symbol: string, over: Partial<{ tradable: boolean; status: string; exchange: string }> = {}) => ({
  symbol, tradable: true, status: "active", exchange: "NASDAQ", ...over,
});

test("keeps active tradable US symbols, drops OTC, inactive and dotted symbols", async () => {
  const fake = createFakeAlpaca({
    assets: [
      asset("AAPL"), asset("IBM", { exchange: "NYSE" }), asset("SPY", { exchange: "ARCA" }), asset("XYZ", { exchange: "AMEX" }),
      asset("CBOE", { exchange: "BATS" }), asset("OTCX", { exchange: "OTC" }), asset("DEAD", { status: "inactive" }),
      asset("HALT", { tradable: false }), asset("BRK.B", { exchange: "NYSE" }), asset("TOOLONG"), asset("AB1"),
    ],
  });
  const symbols = await createUniverse(fake.trading).symbols();
  expect([...symbols].sort()).toEqual(["AAPL", "CBOE", "IBM", "SPY", "XYZ"]);
});

test("names maps each listed symbol to its company name", async () => {
  const fake = createFakeAlpaca({
    assets: [{ ...asset("AAPL"), name: "Apple Inc. Common Stock" }, asset("NONAME"), { ...asset("OTCX", { exchange: "OTC" }), name: "Other" }],
  });
  const names = await createUniverse(fake.trading).names();
  expect([...names]).toEqual([["AAPL", "Apple Inc. Common Stock"]]);
});

test("fetches assets once per ET date", async () => {
  const fake = createFakeAlpaca({ assets: [asset("AAPL")] });
  let calls = 0;
  const trading = { ...fake.trading, getAssets: async () => (calls++, fake.trading.getAssets()) };
  let t = new Date("2026-12-08T15:00:00.000Z");
  const universe = createUniverse(trading, () => t);
  await universe.symbols();
  t = new Date("2026-12-09T03:00:00.000Z"); // still Dec 8 in New York
  await universe.symbols();
  expect(calls).toBe(1);
  t = new Date("2026-12-09T15:00:00.000Z");
  fake.state.assets.push(asset("MSFT"));
  expect((await universe.symbols()).has("MSFT")).toBe(true);
  expect(calls).toBe(2);
});

test("a failed refresh keeps yesterday's list; a failed first fetch throws", async () => {
  const fake = createFakeAlpaca({ assets: [asset("AAPL")] });
  let t = new Date("2026-12-08T15:00:00.000Z");
  const universe = createUniverse(fake.trading, () => t);
  await universe.symbols();
  t = new Date("2026-12-09T15:00:00.000Z");
  fake.state.failNext.getAssets = new AlpacaError(503, "down");
  expect([...(await universe.symbols())]).toEqual(["AAPL"]);

  const cold = createFakeAlpaca();
  cold.state.failNext.getAssets = new AlpacaError(503, "down");
  await expect(createUniverse(cold.trading).symbols()).rejects.toThrow("down");
});
