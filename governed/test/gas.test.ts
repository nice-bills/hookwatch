import { describe, expect, test } from "bun:test";
import { GAS_CEILING, GAS_MULTIPLIER } from "../src/config.js";
import { mintGas, padGas } from "../src/gas.js";

describe("outer gas sizing", () => {
  test("doubles the estimate", () => {
    expect(GAS_MULTIPLIER).toBe(2n);
    expect(padGas(207_000n)).toBe(414_000n);
    expect(padGas(142_000n)).toBe(284_000n);
  });

  test("caps at 30M rather than asking for four times a 20M estimate", () => {
    expect(GAS_CEILING).toBe(30_000_000n);
    expect(padGas(20_000_000n)).toBe(30_000_000n);
    expect(padGas(100_000_000n)).toBe(30_000_000n);
  });

  test("refuses a zero estimate instead of sending a doomed transaction", () => {
    expect(() => padGas(0n)).toThrow(/zero gas estimate/);
  });
});

describe("mint gas", () => {
  test("the catalog limit wins when the estimate is small", () => {
    expect(mintGas(100_000_000n, 1_000_000n)).toBe(100_000_000n);
  });

  test("estimate×2 wins when the chain is charging more than the catalog assumed", () => {
    expect(mintGas(16_777_216n, 10_000_000n)).toBe(20_000_000n);
  });

  test("clamps to the network's maxTxGas instead of sending a rejected transaction", () => {
    expect(mintGas(100_000_000n, 60_000_000n, 100_000_000n)).toBe(100_000_000n);
    expect(mintGas(100_000_000n, 200_000_000n, 100_000_000n)).toBe(100_000_000n);
  });

  test("no estimate: the catalog value alone", () => {
    expect(mintGas(16_777_216n, undefined)).toBe(16_777_216n);
  });
});
