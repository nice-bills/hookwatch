import { describe, expect, test } from "bun:test";
import {
  agentEnsNames,
  DEFAULT_CANARY_ENS,
  DEFAULT_TRADER_ENS,
  RunLogger,
} from "../src/log";

describe("agent identities", () => {
  test("default names and CANARY_ENS / TRADER_ENS overrides", () => {
    expect(agentEnsNames({})).toEqual({
      canary: DEFAULT_CANARY_ENS,
      trader: DEFAULT_TRADER_ENS,
    });
    expect(agentEnsNames({ CANARY_ENS: "a.hookwatch.eth", TRADER_ENS: "b.hookwatch.eth" })).toEqual({
      canary: "a.hookwatch.eth",
      trader: "b.hookwatch.eth",
    });
    expect(agentEnsNames({ CANARY_ENS: "   ", TRADER_ENS: "" })).toEqual({
      canary: DEFAULT_CANARY_ENS,
      trader: DEFAULT_TRADER_ENS,
    });
  });

  test("every canary and trader line carries its ENS name", () => {
    const logger = new RunLogger({
      echo: false,
      agentNames: { canary: "canary.test.eth", trader: "trader.test.eth" },
    });
    expect(logger.log("canary", "swap").ens).toBe("canary.test.eth");
    expect(logger.log("trader", "decision").ens).toBe("trader.test.eth");
    expect(logger.log("system", "demo").ens).toBeUndefined();
  });
});
