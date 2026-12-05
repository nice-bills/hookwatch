import { describe, expect, test } from "bun:test";
import {
  decodeFunctionData,
  encodeFunctionResult,
  type Address,
  type Hex,
} from "viem";
import { quoterAbi } from "../src/abi";
import { CHAINS } from "../src/chains";
import { computePoolId, hookPermissions, type PoolKey } from "../src/decode";
import { replayTransaction, type ReplayClient } from "../src/replay";
import {
  encodeKeyCalldata,
  makeSwapLog,
  makeTransferLog,
  makeWithdrawalLog,
} from "./helpers";

const PM = CHAINS.base.poolManager;
const QUOTER = CHAINS.base.v4Quoter;
const USER = "0xF8c6ae236ae239052592909f2c460bec5626c96e" as Address;
const ROUTER = "0x6fF5693b99212Da76ad316178A184AB56D299b43" as Address;
const THIRD_PARTY = "0xBd0c3ba131329943EbF4B81930DDD72c324Ca265" as Address;
const TOKEN = "0x0E633Cb6DF8917127e7D082d5aF2Ba99D3cB5661" as Address;
const WETH = "0x4200000000000000000000000000000000000006" as Address;
const HOOK = "0x0000000000000000000000000000000000000044" as Address;
const TX_HASH =
  "0x1111111111111111111111111111111111111111111111111111111111111111" as Hex;
const BLOCK = 100n;

const TOKEN_POOL: PoolKey = {
  currency0: TOKEN,
  currency1: WETH,
  fee: 500,
  tickSpacing: 10,
  hooks: HOOK,
};

const NATIVE_POOL: PoolKey = {
  currency0: "0x0000000000000000000000000000000000000000",
  currency1: TOKEN,
  fee: 500,
  tickSpacing: 10,
  hooks: HOOK,
};

interface FakeOptions {
  key?: PoolKey;
  eventOut?: bigint;
  settled?: bigint | null;
  quoted?: bigint | null;
  earlierPoolLog?: boolean;
  includeTransfer?: boolean;
  swapCount?: number;
  /** Output-token transfer from the PoolManager to a third-party fee address. */
  thirdPartyTake?: bigint;
  /** Output-token transfer from the PoolManager to the swap's own hook. */
  hookTake?: bigint;
  /** Output-token transfer from the hook to an address it forwards to. */
  hookForward?: { to: Address; value: bigint };
  /** Output-token transfer from the PoolManager to that forward address. */
  forwardedTake?: bigint;
  /** WETH9 Withdrawal amount after the swap (native-output information). */
  withdrawal?: bigint;
}

function makeFake(opts: FakeOptions = {}) {
  const key = opts.key ?? TOKEN_POOL;
  const id = computePoolId(key);
  const quoted = opts.quoted === undefined ? 1000n : opts.quoted;
  const settled = opts.settled === undefined ? 900n : opts.settled;
  const eventOut = opts.eventOut === undefined ? 900n : opts.eventOut;
  const outputCurrency = key.currency0;
  const swapLog = makeSwapLog({
    id,
    sender: ROUTER,
    // v4 caller deltas: received currency0 (eventOut), paid currency1 (1000).
    amount0: eventOut,
    amount1: -1000n,
    blockNumber: BLOCK,
    logIndex: 5,
    transactionHash: TX_HASH,
    address: PM,
  });
  const logs: any[] = [swapLog];
  if (opts.includeTransfer !== false && settled !== null) {
    logs.push(
      makeTransferLog({
        token: outputCurrency,
        from: PM,
        to: USER,
        value: settled,
        blockNumber: BLOCK,
        logIndex: 6,
        transactionHash: TX_HASH,
      }),
    );
  }
  if (opts.thirdPartyTake !== undefined) {
    logs.push(
      makeTransferLog({
        token: outputCurrency,
        from: PM,
        to: THIRD_PARTY,
        value: opts.thirdPartyTake,
        blockNumber: BLOCK,
        logIndex: 7,
        transactionHash: TX_HASH,
      }),
    );
  }
  if (opts.hookTake !== undefined) {
    logs.push(
      makeTransferLog({
        token: outputCurrency,
        from: PM,
        to: HOOK,
        value: opts.hookTake,
        blockNumber: BLOCK,
        logIndex: 8,
        transactionHash: TX_HASH,
      }),
    );
  }
  if (opts.hookForward) {
    logs.push(
      makeTransferLog({
        token: outputCurrency,
        from: HOOK,
        to: opts.hookForward.to,
        value: opts.hookForward.value,
        blockNumber: BLOCK,
        logIndex: 9,
        transactionHash: TX_HASH,
      }),
    );
  }
  if (opts.forwardedTake !== undefined) {
    logs.push(
      makeTransferLog({
        token: outputCurrency,
        from: PM,
        to: opts.hookForward!.to,
        value: opts.forwardedTake,
        blockNumber: BLOCK,
        logIndex: 10,
        transactionHash: TX_HASH,
      }),
    );
  }
  if (opts.withdrawal !== undefined) {
    logs.push(
      makeWithdrawalLog({
        token: WETH,
        src: PM,
        wad: opts.withdrawal,
        blockNumber: BLOCK,
        logIndex: 8,
        transactionHash: TX_HASH,
      }),
    );
  }
  if ((opts.swapCount ?? 1) > 1) {
    logs.push(
      makeSwapLog({
        id: "0x" + "22".repeat(32),
        sender: ROUTER,
        amount0: 1n,
        amount1: -1n,
        blockNumber: BLOCK,
        logIndex: 7,
        transactionHash: TX_HASH,
        address: PM,
      }),
    );
  }

  const calls: any[] = [];
  const client: ReplayClient = {
    async getTransaction() {
      return {
        hash: TX_HASH,
        from: USER,
        to: ROUTER,
        input: encodeKeyCalldata(key),
      };
    },
    async getTransactionReceipt() {
      return {
        status: "success",
        blockNumber: BLOCK,
        logs,
        from: USER,
        to: ROUTER,
      };
    },
    async getLogs(args: any) {
      if (args.address?.toLowerCase?.() !== PM.toLowerCase()) return [];
      if (args.fromBlock === BLOCK && args.toBlock === BLOCK) {
        return opts.earlierPoolLog
          ? [{ logIndex: 4 }, swapLog]
          : [swapLog];
      }
      return [];
    },
    async call(args: any) {
      calls.push(args);
      if (quoted === null) throw new Error("execution reverted");
      return {
        data: encodeFunctionResult({
          abi: quoterAbi,
          functionName: "quoteExactInputSingle",
          result: [quoted, 100_000n],
        }),
      };
    },
    async readContract() {
      throw new Error("PositionManager fallback should not be reached");
    },
  };

  return { client, calls, id, key };
}

describe("replayTransaction", () => {
  test("detects a shortfall against the quote and computes the take", async () => {
    const { client, calls, id } = makeFake();
    const result = await replayTransaction({
      client,
      chain: CHAINS.base,
      txHash: TX_HASH,
    });

    expect(result.txHash).toBe(TX_HASH);
    expect(result.chainId).toBe(8453);
    expect(result.block).toBe(100);
    expect(result.poolId).toBe(id);
    expect(result.hook).toBe(HOOK);
    expect(result.hookFlags?.bits).toBe("0x44");
    expect(result.hookFlags?.names).toEqual([
      "afterSwap",
      "afterSwapReturnsDelta",
    ]);
    expect(result.amountIn).toBe("1000");
    expect(result.zeroForOne).toBe(false);
    expect(result.quoted).toBe("1000");
    expect(result.eventOut).toBe("900");
    expect(result.settled).toBe("900");
    expect(result.hookTakeFromEvent).toBe("0");
    expect(result.gapVsQuote).toBe("-100");
    expect(result.gapBps).toBe(-1000);
    expect(result.poolStateUnchanged).toBe(true);
    expect(result.verdict).toBe("shortfall");
    expect(result.settledRecipient?.toLowerCase()).toBe(USER.toLowerCase());
    expect(result.poolKeySource).toBe("tx calldata");

    expect(calls).toHaveLength(1);
    expect(calls[0].to).toBe(QUOTER);
    expect(calls[0].blockNumber).toBe(99n);
    const decodedCall = decodeFunctionData({
      abi: quoterAbi,
      data: calls[0].data,
    });
    const params = (decodedCall.args as any)[0];
    expect(params.zeroForOne).toBe(false);
    expect(params.exactAmount).toBe(1000n);
    expect(params.hookData).toBe("0x");
  });

  test("reports clean when settled equals quoted", async () => {
    const { client } = makeFake({ settled: 1000n, eventOut: 1000n });
    const result = await replayTransaction({
      client,
      chain: CHAINS.base,
      txHash: TX_HASH,
    });
    expect(result.verdict).toBe("clean");
    expect(result.gapVsQuote).toBe("0");
    expect(result.hookTakeFromEvent).toBe("0");
    expect(result.poolVerdict).toBe("clean");
  });

  test("a payout above the quote is unknown, not clean", async () => {
    const { client } = makeFake({
      quoted: 1000n,
      settled: 1100n,
      eventOut: 1100n,
    });
    const result = await replayTransaction({
      client,
      chain: CHAINS.base,
      txHash: TX_HASH,
    });
    expect(result.verdict).toBe("unknown");
    expect(result.reason).toBe("quote did not reproduce");
    expect(result.poolVerdict).toBe("unknown");
    expect(result.notes.join(" ")).toContain("did not reproduce");
  });

  test("pool level counts every PoolManager output transfer, including a third-party take", async () => {
    // The 0xbbf0… shape: PM pays the router 0.3% less and a third party the
    // rest, and the two transfers sum to the quote exactly.
    const { client } = makeFake({
      quoted: 12_103_212n,
      eventOut: 12_103_212n,
      settled: 12_066_903n,
      thirdPartyTake: 36_309n,
    });
    const result = await replayTransaction({
      client,
      chain: CHAINS.base,
      txHash: TX_HASH,
    });
    expect(result.settled).toBe("12066903");
    expect(result.verdict).toBe("shortfall");
    expect(result.poolPaid).toBe("12103212");
    expect(result.poolGapVsQuote).toBe("0");
    expect(result.poolVerdict).toBe("clean");
    expect(result.poolTransferCount).toBe(2);
    expect(result.poolPayouts).toHaveLength(2);
    expect(
      result.poolPayouts!.reduce((sum, p) => sum + BigInt(p.value), 0n),
    ).toBe(12_103_212n);
    expect(
      result.poolPayouts!.some(
        (p) => p.to.toLowerCase() === THIRD_PARTY.toLowerCase(),
      ),
    ).toBe(true);
  });

  test("pool level excludes a take paid to the hook itself", async () => {
    // The 0x8dc3 shape: PM pays the recipient the quote and the hook ~1% on
    // top, so the gross total sits 1% above the quote. That extra is the
    // hook's own take; it must not hide the measured pool shortfall.
    const { client } = makeFake({
      quoted: 1000n,
      eventOut: 1000n,
      settled: 990n,
      hookTake: 20n,
    });
    const result = await replayTransaction({
      client,
      chain: CHAINS.base,
      txHash: TX_HASH,
    });
    expect(result.poolGrossPaid).toBe("1010");
    expect(result.poolPaid).toBe("990");
    expect(result.poolGapVsQuote).toBe("-10");
    expect(result.poolGapBps).toBe(-100);
    expect(result.poolVerdict).toBe("shortfall");
    expect(result.poolTransferCount).toBe(1);
    expect(result.poolExcludedTo).toContain(HOOK.toLowerCase());
    expect(result.poolPayouts).toHaveLength(2);
    const hookPayout = result.poolPayouts!.find(
      (p) => p.to.toLowerCase() === HOOK.toLowerCase(),
    )!;
    expect(hookPayout.counted).toBe(false);
    expect(
      result.poolPayouts!.find((p) => p.to.toLowerCase() === USER.toLowerCase())!
        .counted,
    ).toBe(true);
    expect(result.notes.join(" ")).toContain("excluded 20");
  });

  test("pool level also excludes an address the hook forwards its take to", async () => {
    const FORWARD = "0x9999999999999999999999999999999999999999" as Address;
    const { client } = makeFake({
      quoted: 1000n,
      eventOut: 1000n,
      settled: 985n,
      hookTake: 10n,
      hookForward: { to: FORWARD, value: 5n },
      forwardedTake: 5n,
    });
    const result = await replayTransaction({
      client,
      chain: CHAINS.base,
      txHash: TX_HASH,
    });
    // user 985 + hook 10 (forwarded onward) + forward address 5 = 1000.
    expect(result.poolGrossPaid).toBe("1000");
    expect(result.poolPaid).toBe("985");
    expect(result.poolVerdict).toBe("shortfall");
    expect(result.poolExcludedTo).toContain(FORWARD.toLowerCase());
    expect(result.notes.join(" ")).toContain(FORWARD);
  });

  test("native output is unknown because receipts have no ETH transfers", async () => {
    const { client } = makeFake({ key: NATIVE_POOL, includeTransfer: false });
    const result = await replayTransaction({
      client,
      chain: CHAINS.base,
      txHash: TX_HASH,
    });
    expect(result.outputCurrency).toBe(
      "0x0000000000000000000000000000000000000000",
    );
    expect(result.settled).toBeNull();
    expect(result.verdict).toBe("unknown");
    expect(result.notes.join(" ")).toContain("native ETH");
  });

  test("an earlier same-block pool event removes the proof claim", async () => {
    const { client } = makeFake({ earlierPoolLog: true });
    const result = await replayTransaction({
      client,
      chain: CHAINS.base,
      txHash: TX_HASH,
    });
    expect(result.poolStateUnchanged).toBe(false);
    expect(result.verdict).toBe("unknown");
    // the gap is still reported, as information only
    expect(result.gapVsQuote).toBe("-100");
    expect(result.notes.join(" ")).toContain("earlier in the same block");
  });

  test("a missing output transfer leaves settled unknown", async () => {
    const { client } = makeFake({ includeTransfer: false });
    const result = await replayTransaction({
      client,
      chain: CHAINS.base,
      txHash: TX_HASH,
    });
    expect(result.settled).toBeNull();
    expect(result.verdict).toBe("unknown");
    expect(result.notes.join(" ")).toContain("no ERC20 Transfer");
  });

  test("a quote failure is reported as unknown, not as a shortfall", async () => {
    const { client } = makeFake({ quoted: null });
    const result = await replayTransaction({
      client,
      chain: CHAINS.base,
      txHash: TX_HASH,
    });
    expect(result.quoted).toBeNull();
    expect(result.quoteError).toContain("execution reverted");
    expect(result.quoteReverted).toBe(true);
    expect(result.verdict).toBe("unknown");
  });

  test("native output reads a WETH9 Withdrawal as information only", async () => {
    const { client } = makeFake({
      key: NATIVE_POOL,
      includeTransfer: false,
      withdrawal: 777n,
    });
    const result = await replayTransaction({
      client,
      chain: CHAINS.base,
      txHash: TX_HASH,
    });
    expect(result.nativeUnwrapped).toBe("777");
    expect(result.notes.join(" ")).toContain("WETH9 Withdrawal");
    expect(result.verdict).toBe("unknown");
  });

  test("multiple swaps are noted and the first is reported", async () => {
    const { client } = makeFake({ swapCount: 2 });
    const result = await replayTransaction({
      client,
      chain: CHAINS.base,
      txHash: TX_HASH,
    });
    expect(result.notes.join(" ")).toContain("2 v4 swaps");
  });

  test("hook permissions helper agrees with the reported flags", () => {
    expect(hookPermissions(HOOK).hasSwapDelta).toBe(true);
  });
});
