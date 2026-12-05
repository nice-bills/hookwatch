/**
 * Regression test on a real Base mainnet receipt.
 *
 * Tx 0xe4bdc8... is a flash-loan arb through a v4 pool with an
 * afterSwap-return-delta hook. The caller paid 10,000,000 USDC and received
 * 1,235,990 of the hook's token; the PoolManager actually transferred
 * 1,235,743 (the hook take is 247). The V4Quoter at block-1 returns exactly
 * 1,235,743, so this is a clean, real-world example of the Hook Watch proof.
 *
 * The test also pins the v4 Swap-event sign convention: positive amounts are
 * what the caller received, negative amounts are what the caller paid.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  compareOutcome,
  computePoolId,
  decodeSwapLog,
  decodeTransferLog,
  parseSwapDirection,
  selectSettled,
  type RawLog,
} from "../src/decode";

function fixture(name: string): any {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"),
  );
}

function index(log: any): number {
  return Number(BigInt(log.logIndex));
}

const clean = fixture("clean-swap-receipt.json");
const PM = "0x498581ff718922c3f8e6a244956af099b2652b2b";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

describe("real Base receipt 0xe4bdc8...", () => {
  test("the PoolKey hashes to the Swap event's pool id", () => {
    expect(computePoolId(clean.poolKey).toLowerCase()).toBe(
      clean.poolId.toLowerCase(),
    );
  });

  test("the sign convention matches v4-core: negative paid, positive received", () => {
    const swap = decodeSwapLog(clean.swapLog as RawLog)!;
    expect(swap.amount0).toBe(-10_000_000n);
    expect(swap.amount1).toBe(1_235_990n);

    const direction = parseSwapDirection(swap.amount0, swap.amount1)!;
    expect(direction.zeroForOne).toBe(true);
    expect(direction.amountIn).toBe(10_000_000n);
    expect(direction.eventOut).toBe(1_235_990n);
    expect(direction.inputIndex).toBe(0);
    expect(direction.outputIndex).toBe(1);
    expect(clean.poolKey.currency0.toLowerCase()).toBe(USDC.toLowerCase());
  });

  test("transfers confirm the caller paid USDC and received the output token", () => {
    const logs = clean.receiptLogs as RawLog[];
    const swapIndex = index(clean.swapLog);
    const transfers = logs
      .filter((log) => index(log) > swapIndex)
      .map((log) => decodeTransferLog(log))
      .filter((t): t is NonNullable<typeof t> => t !== null);

    const sender = "0x" + clean.swapLog.topics[2].slice(-40);
    const usdcIn = transfers.filter(
      (t) =>
        t.token.toLowerCase() === USDC.toLowerCase() &&
        t.from.toLowerCase() === sender.toLowerCase() &&
        t.to.toLowerCase() === PM.toLowerCase(),
    );
    expect(usdcIn.reduce((a, t) => a + t.value, 0n)).toBe(10_000_000n);

    const out = selectSettled(
      transfers,
      clean.poolKey.currency1,
      [clean.txFrom, sender],
    );
    expect(out.settled).toBe(1_235_743n);

    const comparison = compareOutcome({
      quoted: 1_235_743n,
      settled: out.settled,
      eventOut: 1_235_990n,
      poolStateUnchanged: true,
    });
    expect(comparison.verdict).toBe("clean");
    expect(comparison.gapVsQuote).toBe(0n);
    expect(comparison.hookTakeFromEvent).toBe(247n);
  });
});
