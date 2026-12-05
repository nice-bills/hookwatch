import { describe, expect, test } from "bun:test";
import { getAddress } from "viem";
import { normalizeDeployment } from "../src/config";
import { fixture } from "./helpers";

describe("deployment loading", () => {
  test("fixture loads with two tokens, three pools and ENS names", () => {
    const { deployment } = fixture();
    expect(Object.keys(deployment.tokens)).toEqual(["hwUSD", "hwETH"]);
    expect(deployment.pools).toHaveLength(3);
    expect(
      deployment.hooks.some(
        (h) => h.ensName === "3000000000000000000000000000000000000003.hooks.hookwatch.eth",
      ),
    ).toBe(true);
  });

  test("accepts the deploy lane's likely shape: hooks map, nested pool key, string tokens", () => {
    const currency0 = "0x1000000000000000000000000000000000000001";
    const currency1 = "0x1000000000000000000000000000000000000002";
    const hook = "0x3000000000000000000000000000000000000002";
    const deployment = normalizeDeployment(
      {
        chainId: 11155111,
        tokens: { hwUSD: currency0, hwETH: { address: currency1, symbol: "hwETH", decimals: 6 } },
        hookWatch: "0x2000000000000000000000000000000000000001",
        hooks: { disclosedFeeHook: hook },
        pools: [
          {
            label: "nested key pool",
            key: { currency0, currency1, fee: 500, tickSpacing: 10, hooks: hook },
          },
        ],
      },
      "test",
    );
    expect(deployment.tokens.hwETH.decimals).toBe(6);
    expect(deployment.tokens.hwUSD.symbol).toBe("hwUSD");
    expect(deployment.hooks[0].label).toBe("disclosedFeeHook");
    expect(deployment.pools[0].poolId).toMatch(/^0x[0-9a-f]{64}$/);
    expect(deployment.pools[0].fee).toBe(500);
  });

  test("merges ENS names from config ens.lookup", () => {
    const hook = "0x3000000000000000000000000000000000000002";
    const deployment = normalizeDeployment(
      {
        tokens: {
          A: "0x1000000000000000000000000000000000000001",
          B: "0x1000000000000000000000000000000000000002",
        },
        hookWatch: "0x2000000000000000000000000000000000000001",
        hooks: { honest: hook },
        ens: { lookup: { [getAddress(hook)]: "honest.hookwatch.eth" } },
        pools: [
          {
            label: "p",
            currency0: "0x1000000000000000000000000000000000000001",
            currency1: "0x1000000000000000000000000000000000000002",
            fee: 3000,
            tickSpacing: 60,
            hooks: hook,
          },
        ],
      },
      "test",
    );
    expect(deployment.hooks[0].ensName).toBe("honest.hookwatch.eth");
  });

  test("rejects a deployment without pools", () => {
    expect(() =>
      normalizeDeployment(
        {
          tokens: {
            A: "0x1000000000000000000000000000000000000001",
            B: "0x1000000000000000000000000000000000000002",
          },
          hookWatch: "0x2000000000000000000000000000000000000001",
          hooks: {},
          pools: [],
        },
        "test",
      ),
    ).toThrow(/pools/);
  });
});
