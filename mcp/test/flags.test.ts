import { describe, expect, test } from "bun:test";
import {
  HOOK_FLAGS_ALL,
  canChangeSwapAmounts,
  decodeHookFlags,
  hookCapabilities,
  hookFlagBits,
  hookPermissionFlags,
} from "../src/flags.js";

// The planted hook ends in 0x0044: afterSwap (bit 6) + afterSwapReturnsDelta (bit 2).
const PLANTED = "0x191339C561F3cd9e05e71C235859467F3d544044";
const ADD_LIQUIDITY = "0x0000000000000000000000000000000000000800";

describe("v4 hook permission flags (offline)", () => {
  test("decodes all 14 bits with the v4 names", () => {
    const decoded = decodeHookFlags(PLANTED);
    expect(decoded).toHaveLength(14);
    expect(decoded.map((flag) => flag.bit)).toEqual([13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
    expect(new Set(decoded.map((flag) => flag.name)).size).toBe(14);
    expect(HOOK_FLAGS_ALL).toHaveLength(14);
  });

  test("reads the low 14 bits of the address", () => {
    expect(hookFlagBits(PLANTED) & (1 << 6)).toBeTruthy();
    expect(hookFlagBits(PLANTED) & (1 << 2)).toBeTruthy();
    expect(hookFlagBits(PLANTED) & (1 << 7)).toBeFalsy();
    expect(hookFlagBits("not-an-address")).toBe(0);
  });

  test("names the flags a hook sets", () => {
    expect(hookPermissionFlags(PLANTED)).toEqual(["afterSwap", "afterSwapReturnsDelta"]);
    expect(hookPermissionFlags("0x0000000000000000000000000000000000000100")).toEqual([
      "afterRemoveLiquidity",
    ]);
    expect(hookPermissionFlags("0x0000000000000000000000000000000000000000")).toEqual([]);
  });

  test("turns bits into plain-words capabilities, deduped", () => {
    expect(hookCapabilities(PLANTED)).toEqual([
      "runs code after every swap",
      "can change swap amounts",
    ]);
    const add = decodeHookFlags(ADD_LIQUIDITY)
      .filter((flag) => flag.enabled)
      .map((flag) => flag.name);
    expect(add).toEqual(["beforeAddLiquidity"]);
    expect(hookCapabilities(ADD_LIQUIDITY)).toEqual(["can block or reprice liquidity adds"]);
  });

  test("only the returns-delta bits count as changing swap amounts", () => {
    expect(canChangeSwapAmounts(PLANTED)).toBe(true);
    expect(canChangeSwapAmounts("0x0000000000000000000000000000000000000080")).toBe(false); // beforeSwap
    expect(canChangeSwapAmounts("0x0000000000000000000000000000000000000004")).toBe(true); // afterSwapReturnsDelta
  });
});
