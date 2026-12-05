import { describe, expect, test } from "bun:test";
import { encodeFunctionData } from "viem";
import { computePoolId, hookWatchAbi, Mode, poolKeyComponents } from "../src/abi";
import { loadDeployment } from "../src/config";
import { toPoolKey } from "../src/util";

describe("IHookWatch ABI", () => {
  test("guardedSwap has the six frozen inputs and a uint8 mode", () => {
    const fn = hookWatchAbi.find((item) => item.type === "function" && item.name === "guardedSwap");
    expect(fn).toBeDefined();
    if (!fn || fn.type !== "function") throw new Error("missing");
    expect(fn.inputs.map((i) => i.type)).toEqual([
      "tuple",
      "bool",
      "uint128",
      "uint256",
      "uint8",
      "bytes",
    ]);
    expect(Mode.Report).toBe(0);
    expect(Mode.Protect).toBe(1);
  });

  test("encodes Report and Protect calls", () => {
    const key = {
      currency0: "0x1000000000000000000000000000000000000001",
      currency1: "0x1000000000000000000000000000000000000002",
      fee: 3000,
      tickSpacing: 60,
      hooks: "0x3000000000000000000000000000000000000002",
    } as const;
    const report = encodeFunctionData({
      abi: hookWatchAbi,
      functionName: "guardedSwap",
      args: [key, true, 1n, 0n, Mode.Report, "0x"],
    });
    const protect = encodeFunctionData({
      abi: hookWatchAbi,
      functionName: "guardedSwap",
      args: [key, true, 1n, 0n, Mode.Protect, "0x"],
    });
    expect(report).toMatch(/^0x[0-9a-f]+$/);
    expect(report).not.toBe(protect);
  });

  test("poolId matches keccak256(abi.encode(PoolKey)) and the fixture is consistent", () => {
    const deployment = loadDeployment({ preferFixture: true });
    for (const pool of deployment.pools) {
      expect(pool.poolId).toBe(computePoolId(toPoolKey(pool)));
    }
    expect(poolKeyComponents.map((c) => c.name)).toEqual([
      "currency0",
      "currency1",
      "fee",
      "tickSpacing",
      "hooks",
    ]);
  });
});
