import { describe, expect, test } from "bun:test";
import { recheckShortfalls } from "../src/scan-wide";

function check(over: any = {}) {
  return {
    hook: "0x1",
    poolId: "0x" + "aa".repeat(32),
    txHash: "0x" + "bb".repeat(32),
    block: 100,
    verdict: "shortfall",
    quoted: "100000",
    settled: "99000",
    eventOut: "99000",
    gapVsQuote: "-1000",
    gapBps: -100,
    ...over,
  } as any;
}

function result(gap: string | null, verdict = "shortfall") {
  return {
    verdict,
    gapVsQuote: gap,
    gapBps: gap === null ? null : Number(gap) / 1000,
    quoteError: null,
    poolStateUnchanged: true,
  } as any;
}

describe("recheckShortfalls", () => {
  test("confirms a recheck that reproduces the same gap", async () => {
    const checks = [check()];
    const records = await recheckShortfalls(checks, 2, 0.1, async () =>
      result("-1000"),
    );
    expect(records).toHaveLength(1);
    expect(records[0].confirmed).toBe(true);
    expect(records[0].attempts.every((a: any) => a.reproduced)).toBe(true);
    expect(checks[0].unconfirmed).toBeUndefined();
  });

  test("does not confirm the same verdict with a different gap", async () => {
    const checks = [check()];
    // Both are "shortfall", but 2,000 base units apart (200 bps).
    const records = await recheckShortfalls(checks, 2, 0.1, async () =>
      result("-3000"),
    );
    expect(records[0].confirmed).toBe(false);
    expect(records[0].attempts[0].gapDiffBps).toBe(-200);
    expect(records[0].attempts[0].reproduced).toBe(false);
    expect(checks[0].unconfirmed).toBe(true);
  });

  test("does not confirm a recheck that errored", async () => {
    const checks = [check()];
    const records = await recheckShortfalls(checks, 1, 0.1, async () => {
      throw new Error("HTTP request failed");
    });
    expect(records[0].confirmed).toBe(false);
    expect(records[0].attempts[0].error).toContain("HTTP request failed");
    expect(checks[0].unconfirmed).toBe(true);
  });

  test("ignores swaps that are not shortfalls", async () => {
    const checks = [check({ verdict: "clean", gapVsQuote: "0" })];
    const records = await recheckShortfalls(checks, 2, 0.1, async () => {
      throw new Error("should not run");
    });
    expect(records).toHaveLength(0);
  });
});
