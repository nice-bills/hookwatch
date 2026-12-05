import { describe, expect, test } from "bun:test";
import { ShortfallError } from "../src/types";
import { toPoolKey } from "../src/util";
import { fixture, poolByLabel } from "./helpers";

describe("DryChain (fixture-backed chain)", () => {
  test("honest pool: settled equals quoted and a clean trade is recorded", async () => {
    const { deployment, chain } = fixture();
    const pool = poolByLabel(deployment, "disclosed-fee");
    const quoted = await chain.quote(pool, true, 10n ** 18n);
    expect(quoted).toBe(997_000_000_000_000_000n);

    const result = await chain.guardedSwap({
      key: toPoolKey(pool),
      zeroForOne: true,
      amountIn: 10n ** 18n,
      minOut: 0n,
      mode: "Report",
    });
    expect(result.settled).toBe(quoted);
    expect(result.proofId).toBeUndefined();

    const record = await chain.record(pool.hooks);
    expect(record.cleanTrades).toBe(1n);
    expect(record.shortfalls).toBe(0n);
    expect(await chain.isFlagged(pool.hooks)).toBe(false);
  });

  test("planted pool: 18% shortfall becomes a proof and flags the hook", async () => {
    const { deployment, chain } = fixture();
    const pool = poolByLabel(deployment, "planted");
    const amountIn = 10n ** 15n;
    const quoted = await chain.quote(pool, true, amountIn);
    const result = await chain.guardedSwap({
      key: toPoolKey(pool),
      zeroForOne: true,
      amountIn,
      minOut: 0n,
      mode: "Report",
    });

    expect(result.settled).toBe(819_180_000_000_000n);
    expect((await chain.proofCount())).toBe(1n);
    expect(result.proofId).toBe(0n);

    const proof = await chain.proof(0n);
    expect(proof.hook).toBe(pool.hooks);
    expect(proof.poolId).toBe(pool.poolId);
    expect(proof.quoted).toBe(quoted);
    expect(proof.settled).toBe(result.settled);
    expect(proof.amountIn).toBe(amountIn);

    const record = await chain.record(pool.hooks);
    expect(record.shortfalls).toBe(1n);
    expect(record.worstGapBps).toBe(1800n);
    expect(record.lastShortfallBlock).toBe(19_000_001n);
    expect(await chain.isFlagged(pool.hooks)).toBe(true);
  });

  test("Protect mode reverts and records nothing", async () => {
    const { deployment, chain } = fixture();
    const pool = poolByLabel(deployment, "planted");
    await expect(
      chain.guardedSwap({
        key: toPoolKey(pool),
        zeroForOne: true,
        amountIn: 10n ** 15n,
        minOut: 0n,
        mode: "Protect",
      }),
    ).rejects.toBeInstanceOf(ShortfallError);
    expect(await chain.proofCount()).toBe(0n);
    expect((await chain.record(pool.hooks)).shortfalls).toBe(0n);
    expect(await chain.isFlagged(pool.hooks)).toBe(false);
  });

  test("minOut is enforced", async () => {
    const { deployment, chain } = fixture();
    const pool = poolByLabel(deployment, "disclosed-fee");
    await expect(
      chain.guardedSwap({
        key: toPoolKey(pool),
        zeroForOne: true,
        amountIn: 10n ** 18n,
        minOut: 10n ** 18n,
        mode: "Report",
      }),
    ).rejects.toThrow(/MinOutNotMet/);
    expect(await chain.proofCount()).toBe(0n);
  });

  test("unknown hooks read as zero and account balances are tracked", async () => {
    const { chain } = fixture();
    const unknown = "0x9999999999999999999999999999999999999999";
    const record = await chain.record(unknown);
    expect(record.cleanTrades).toBe(0n);
    expect(record.worstGapBps).toBe(0n);
    expect(await chain.balanceOf(unknown, chain.account())).toBe(0n);
  });

  test("seed helpers let tests model a record written elsewhere", async () => {
    const { deployment, chain } = fixture();
    const pool = poolByLabel(deployment, "disclosed-fee");
    chain.seedRecord(pool.hooks, { shortfalls: 2n, worstGapBps: 500n });
    expect(await chain.isFlagged(pool.hooks)).toBe(true);
    expect((await chain.record(pool.hooks)).worstGapBps).toBe(500n);
  });
});
