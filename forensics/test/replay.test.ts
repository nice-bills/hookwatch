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
import { encodeKeyCalldata, makeSwapLog, makeTransferLog } from "./helpers";

const PM = CHAINS.base.poolManager;
const QUOTER = CHAINS.base.v4Quoter;
const USER = "0xF8c6ae236ae239052592909f2c460bec5626c96e" as Address;
const ROUTER = "0x6fF5693b99212Da76ad316178A184AB56D299b43" as Address;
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
