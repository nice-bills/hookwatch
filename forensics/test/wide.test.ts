import { describe, expect, test } from "bun:test";
import type { Address } from "viem";
import { NATIVE_CURRENCY } from "../src/chains";
import type { PoolKey } from "../src/decode";
import {
  buildCandidates,
  countSwapsByTx,
  headline,
  markFirstInBlock,
  NO_HOOK,
  pickHookSamples,
  summarizeHooks,
  swapKey,
  type WideSwap,
} from "../src/wide";

const HOOK = "0x00000000000000000000000000000000000000c4" as Address;
const TOKEN = "0x0E633Cb6DF8917127e7D082d5aF2Ba99D3cB5661" as Address;
const WETH = "0x4200000000000000000000000000000000000006" as Address;

const key: PoolKey = {
  currency0: TOKEN,
  currency1: WETH,
  fee: 500,
  tickSpacing: 10,
  hooks: HOOK,
};

function swap(over: Partial<WideSwap> = {}): WideSwap {
  return {
    tx: "0x" + "11".repeat(32),
    block: 100,
    index: 1,
    id: "0x" + "aa".repeat(32),
    amount0: 1000n,
    amount1: -2000n,
    sender: "0x00000000000000000000000000000000000000ff",
    ...over,
  };
}

describe("markFirstInBlock", () => {
  test("marks only the first swap for a pool in a block", () => {
    const a = swap({ block: 100, index: 5 });
    const b = swap({ block: 100, index: 9 });
    const c = swap({ block: 101, index: 2 });
    const first = markFirstInBlock([a, b, c]);
    expect(first.has(swapKey(a))).toBe(true);
    expect(first.has(swapKey(b))).toBe(false);
    expect(first.has(swapKey(c))).toBe(true);
  });

  test("orders by log index, not input order", () => {
    const late = swap({ block: 100, index: 8 });
    const early = swap({ block: 100, index: 3 });
    const first = markFirstInBlock([late, early]);
    expect(first.has(swapKey(early))).toBe(true);
    expect(first.has(swapKey(late))).toBe(false);
  });

  test("counts swaps per transaction", () => {
    const counts = countSwapsByTx([
      swap({ tx: "0x1", index: 1 }),
      swap({ tx: "0x1", index: 2 }),
      swap({ tx: "0x2", index: 3 }),
    ]);
    expect(counts.get("0x1")).toBe(2);
    expect(counts.get("0x2")).toBe(1);
  });
});

describe("buildCandidates", () => {
  test("skips the zero hook and zero/zero swaps", () => {
    const noHook: PoolKey = { ...key, hooks: NO_HOOK };
    const good = swap({ index: 1 });
    const zero = swap({ index: 2, amount0: 0n, amount1: 0n });
    const pools = new Map([
      ["0xaa", [good, zero]],
      ["0xbb", [swap({ id: "0xbb" })]],
    ]);
    const keys = new Map([
      ["0xaa", key],
      ["0xbb", noHook],
    ]);
    const byHook = buildCandidates(pools, keys, [good, zero]);
    expect([...byHook.keys()]).toEqual([HOOK.toLowerCase()]);
    expect(byHook.get(HOOK.toLowerCase())!).toHaveLength(1);
  });

  test("detects native output and multi-swap transactions", () => {
    const nativeKey: PoolKey = {
      ...key,
      currency0: NATIVE_CURRENCY,
      currency1: TOKEN,
    };
    // receiving currency0 (native) while paying currency1 => native out
    const s = swap({ amount0: 500n, amount1: -1000n });
    const otherTx = swap({ tx: s.tx, index: 2, amount0: 1n, amount1: -1n });
    const pools = new Map([["0xaa", [s, otherTx]]]);
    const keys = new Map([["0xaa", nativeKey]]);
    const byHook = buildCandidates(pools, keys, [s, otherTx]);
    const candidates = byHook.get(HOOK.toLowerCase())!;
    expect(candidates).toHaveLength(2);
    expect(candidates[0].nativeOut).toBe(true);
    expect(candidates[0].multiSwapTx).toBe(true);
  });
});

describe("pickHookSamples", () => {
  test("prefers first-in-block and ERC20 output, and distinct transactions", () => {
    const firstClean = swap({ tx: "0x1", block: 10, index: 1 });
    const laterClean = swap({ tx: "0x2", block: 10, index: 5 });
    const native = swap({
      tx: "0x3",
      block: 11,
      index: 1,
      amount0: 1n,
      amount1: -1n,
    });
    const sameTx = swap({ tx: "0x1", block: 12, index: 1 });
    const nativeKey: PoolKey = { ...key, currency1: NATIVE_CURRENCY };
    // Make only the native candidate native-out: pool key gives currency0
    // native, so a swap that receives currency0 is native out.
    const nativeOutKey: PoolKey = {
      ...nativeKey,
      currency0: NATIVE_CURRENCY,
      currency1: TOKEN,
    };
    const pools = new Map([["0xaa", [laterClean, firstClean, sameTx]]]);
    const keys = new Map([["0xaa", key]]);
    const byHook = buildCandidates(pools, keys, [
      firstClean,
      laterClean,
      sameTx,
    ]);
    const picks = pickHookSamples(byHook.get(HOOK.toLowerCase())!, 2);
    expect(picks.map((p) => p.swap.tx)).toEqual(["0x1", "0x2"]);

    const nativePools = new Map([["0xcc", [native]]]);
    const nativeKeys = new Map([["0xcc", nativeOutKey]]);
    const nativeHook = buildCandidates(nativePools, nativeKeys, [native]);
    expect(
      nativeHook.get(HOOK.toLowerCase())![0].nativeOut,
    ).toBe(true);
  });
});

describe("summarizeHooks", () => {
  test("classifies hooks and prints the headline", () => {
    const { hooks, totals } = summarizeHooks(
      [
        { hook: "0x1", verdict: "shortfall", gapBps: -50, txHash: "0xa" },
        { hook: "0x1", verdict: "clean", gapBps: 0, txHash: "0xb" },
        { hook: "0x2", verdict: "clean", gapBps: 0, txHash: "0xc" },
        { hook: "0x3", verdict: "unknown", gapBps: -10, txHash: "0xd" },
      ],
      ["0x1", "0x2", "0x3"],
    );
    expect(totals).toMatchObject({
      hooks: 3,
      shortfall: 1,
      clean: 1,
      unknown: 1,
      swaps: 4,
    });
    const first = hooks.find((h) => h.hook === "0x1")!;
    expect(first.status).toBe("shortfall");
    expect(first.maxGapBps).toBe(-50);
    expect(first.maxShortfallBps).toBe(50);
    expect(first.shortfallTxs).toEqual(["0xa"]);
    expect(headline(totals)).toContain("of 3 hooks");
  });

  test("a hook with no checks is still counted as unknown", () => {
    const { totals } = summarizeHooks([], ["0x1", "0x2"]);
    expect(totals).toMatchObject({ hooks: 2, unknown: 2 });
  });
});
