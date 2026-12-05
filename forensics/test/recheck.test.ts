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

function poolResult(poolGap: string | null, poolVerdict = "shortfall") {
  return {
    verdict: "unknown",
    gapVsQuote: null,
    gapBps: null,
    poolVerdict,
    poolGapVsQuote: poolGap,
    poolGapBps: poolGap === null ? null : Number(poolGap) / 1000,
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

  test("rechecks a pool-level shortfall even when the user level is clean", async () => {
    const checks = [
      check({
        verdict: "clean",
        gapVsQuote: "0",
        settled: "100000",
        poolVerdict: "shortfall",
        poolGapVsQuote: "-2000",
        poolGapBps: -200,
      }),
    ];
    const records = await recheckShortfalls(checks, 2, 0.1, async () =>
      poolResult("-2000"),
    );
    expect(records).toHaveLength(1);
    expect(records[0].level).toBe("pool");
    expect(records[0].confirmed).toBe(true);
    expect(records[0].attempts.every((a: any) => a.reproduced)).toBe(true);
    expect(checks[0].unconfirmed).toBeUndefined();
    expect(checks[0].poolUnconfirmed).toBeUndefined();
  });

  test("an unreproduced pool-level shortfall is marked poolUnconfirmed", async () => {
    const checks = [
      check({
        verdict: "clean",
        gapVsQuote: "0",
        settled: "100000",
        poolVerdict: "shortfall",
        poolGapVsQuote: "-2000",
        poolGapBps: -200,
      }),
    ];
    const records = await recheckShortfalls(checks, 2, 0.1, async () =>
      poolResult("-4000"),
    );
    expect(records[0].level).toBe("pool");
    expect(records[0].confirmed).toBe(false);
    expect(checks[0].poolUnconfirmed).toBe(true);
    expect(checks[0].unconfirmed).toBeUndefined();
  });

  test("rechecks both levels independently when both are short", async () => {
    const checks = [
      check({
        poolVerdict: "shortfall",
        poolGapVsQuote: "-2000",
        poolGapBps: -200,
      }),
    ];
    const records = await recheckShortfalls(checks, 1, 0.1, async () => ({
      verdict: "shortfall",
      gapVsQuote: "-1000",
      gapBps: -100,
      poolVerdict: "shortfall",
      poolGapVsQuote: "-2000",
      poolGapBps: -200,
      quoteError: null,
      poolStateUnchanged: true,
    }));
    expect(records.map((r: any) => r.level)).toEqual(["user", "pool"]);
    expect(records.every((r: any) => r.confirmed)).toBe(true);
  });
});
