import { expect, test } from "bun:test";
import { openDb } from "../db";
import { getSetting, setSetting } from "../db/settings";
import { RISK_DEFAULTS, RiskSettingsError, getRisk, importRiskFromEnv, readRiskOverrides, saveRiskOverrides } from "./settings";

test("with nothing saved, the limits are the code defaults", () => {
  const db = openDb(":memory:");
  expect(getRisk(db)).toEqual(RISK_DEFAULTS);
  expect(readRiskOverrides(db)).toEqual({});
});

test("saved overrides replace only their own fields", () => {
  const db = openDb(":memory:");
  saveRiskOverrides(db, { maxOpenPositions: 12, maxInvestedPct: 0.95 });
  expect(getRisk(db)).toEqual({ ...RISK_DEFAULTS, maxOpenPositions: 12, maxInvestedPct: 0.95 });
  expect(readRiskOverrides(db)).toEqual({ maxOpenPositions: 12, maxInvestedPct: 0.95 });
});

test("saving replaces the whole override set, and a value equal to its default is not pinned", () => {
  const db = openDb(":memory:");
  saveRiskOverrides(db, { maxOpenPositions: 12, maxAdds: 3 });
  const saved = saveRiskOverrides(db, { maxAdds: 3, minConfidence: RISK_DEFAULTS.minConfidence });
  expect(saved).toEqual({ maxAdds: 3 });
  expect(readRiskOverrides(db)).toEqual({ maxAdds: 3 });
  expect(getRisk(db).maxOpenPositions).toBe(RISK_DEFAULTS.maxOpenPositions);
});

test("out-of-range, fractional and inconsistent values are refused and nothing is saved", () => {
  const db = openDb(":memory:");
  saveRiskOverrides(db, { maxAdds: 2 });
  const refused = (overrides: Parameters<typeof saveRiskOverrides>[1], text: string) => {
    expect(() => saveRiskOverrides(db, overrides)).toThrow(RiskSettingsError);
    expect(() => saveRiskOverrides(db, overrides)).toThrow(text);
  };
  refused({ maxPositionPct: 5 }, "maxPositionPct");
  refused({ maxOpenPositions: 2.5 }, "whole number");
  refused({ minConfidence: 0 }, "above 0");
  refused({ minConfidence: -1 }, "above 0");
  refused({ minStopPct: 0.2 }, "minStopPct");
  refused({ maxAdds: Number.NaN }, "maxAdds");
  expect(readRiskOverrides(db)).toEqual({ maxAdds: 2 });
});

test("a stored row with junk keeps the valid fields and ignores the rest", () => {
  const db = openDb(":memory:");
  setSetting(db, "risk", JSON.stringify({ maxAdds: 2, nonsense: 5, maxOpenPositions: "ten" }));
  expect(readRiskOverrides(db)).toEqual({ maxAdds: 2 });
  setSetting(db, "risk", "not json");
  expect(getRisk(db)).toEqual(RISK_DEFAULTS);
});

test("the env import runs once: it copies RISK_* values in, then env is never read again", () => {
  const db = openDb(":memory:");
  const imported = importRiskFromEnv(db, { RISK_MAX_OPEN_POSITIONS: "12", RISK_MAX_INVESTED_PCT: "0.95", RISK_MIN_CONFIDENCE: "" });
  expect(imported).toEqual({ maxOpenPositions: 12, maxInvestedPct: 0.95 });
  expect(getRisk(db)).toMatchObject({ maxOpenPositions: 12, maxInvestedPct: 0.95, minConfidence: RISK_DEFAULTS.minConfidence });

  expect(importRiskFromEnv(db, { RISK_MAX_OPEN_POSITIONS: "3" })).toBeNull();
  expect(getRisk(db).maxOpenPositions).toBe(12);
});

test("with no RISK_* in env the import still marks itself done, so later env values are ignored", () => {
  const db = openDb(":memory:");
  expect(importRiskFromEnv(db, {})).toEqual({});
  expect(getSetting(db, "risk")).toBe("{}");
  expect(importRiskFromEnv(db, { RISK_MAX_ADDS: "5" })).toBeNull();
  expect(getRisk(db).maxAdds).toBe(RISK_DEFAULTS.maxAdds);
});

test("an invalid RISK_* value at import is refused by name, so a typo cannot start the bot", () => {
  const db = openDb(":memory:");
  expect(() => importRiskFromEnv(db, { RISK_MAX_POSITION_PCT: "5" })).toThrow("RISK_MAX_POSITION_PCT");
  expect(() => importRiskFromEnv(db, { RISK_MAX_OPEN_POSITIONS: "abc" })).toThrow("RISK_MAX_OPEN_POSITIONS");
  expect(getSetting(db, "risk")).toBeNull();
});
