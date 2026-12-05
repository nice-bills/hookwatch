#!/usr/bin/env bun
/**
 * Replay one v4 swap from the public record and compare it with the official
 * V4Quoter at the block before the trade.
 *
 *   bun src/replay.ts <txHash> --rpc <url> [--chain base|sepolia] [--pool <id>]
 *
 * Output is JSON on stdout. Amounts are decimal strings (wei / token base
 * units) because they do not fit safely in a JSON number.
 */

import {
  decodeFunctionResult,
  encodeFunctionData,
  type Address,
  type Hex,
} from "viem";
import { quoterAbi } from "./abi";
import {
  CHAINS,
  isChainName,
  NATIVE_CURRENCY,
  type ChainConfig,
} from "./chains";
import { createClient, errorMessage, rpcHost, sleep } from "./client";
import {
  compareOutcome,
  computePoolId,
  decodeSwapLog,
  decodeTransferLog,
  DEFAULT_TOLERANCE_BPS,
  hasEarlierPoolLog,
  hookPermissions,
  parseSwapDirection,
  selectSettled,
  type PoolKey,
  type RawLog,
  type SettledResult,
  type SwapEventArgs,
  type SwapDirection,
  type Verdict,
} from "./decode";
import { resolvePoolKey } from "./poolKey";

export interface ReplayClient {
  getTransaction(args: { hash: Hex }): Promise<any>;
  getTransactionReceipt(args: { hash: Hex }): Promise<any>;
  getLogs(args: any): Promise<readonly any[]>;
  call(args: any): Promise<{ data?: Hex }>;
  readContract(args: any): Promise<any>;
}

export interface ReplayOptions {
  client: ReplayClient;
  chain: ChainConfig;
  txHash: Hex;
  /** Select a specific pool when the transaction swaps more than one. */
  poolId?: Hex;
  /** Politeness delay before each RPC call (0 for one-off CLI use). */
  paceMs?: number;
  toleranceBps?: number;
}

export interface ReplayResult {
  txHash: string;
  chainId: number;
  block: number;
  poolId: string | null;
  hook: string | null;
  hookFlags: { bits: string; names: string[] } | null;
  amountIn: string | null;
  zeroForOne: boolean | null;
  quoted: string | null;
  eventOut: string | null;
  settled: string | null;
  hookTakeFromEvent: string | null;
  gapVsQuote: string | null;
  gapBps: number | null;
  /**
   * True when no earlier PoolManager event touched this pool in the block.
   * Pool-level only: hook storage, block.timestamp / block.number and the
   * trade's hookData can still differ, so a gap is information, not proof.
   */
  poolStateUnchanged: boolean;
  verdict: Verdict;
  notes: string[];
  // context (not required by the brief, useful for reports)
  poolKey: PoolKey | null;
  poolKeySource: string;
  inputCurrency: string | null;
  outputCurrency: string | null;
  fee: number | null;
  tickSpacing: number | null;
  swapSender: string | null;
  txFrom: string | null;
  settledRecipient: string | null;
  settledTransferCount: number | null;
  quoteBlock: number | null;
  quoteError: string | null;
  stateCheckError: string | null;
  rpc: string;
}

function amount(value: bigint | null | undefined): string | null {
  return value === null || value === undefined ? null : value.toString();
}

function uniqueAddresses(addresses: string[]): Address[] {
  const seen = new Set<string>();
  const out: Address[] = [];
  for (const a of addresses) {
    const key = a.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a as Address);
  }
  return out;
}

interface SwapEntry {
  log: RawLog;
  args: SwapEventArgs;
}

function collectSwaps(receipt: any, chain: ChainConfig): SwapEntry[] {
  const out: SwapEntry[] = [];
  for (const log of receipt.logs ?? []) {
    if (log.address?.toLowerCase() !== chain.poolManager.toLowerCase()) {
      continue;
    }
    const args = decodeSwapLog(log as RawLog);
    if (args) out.push({ log: log as RawLog, args });
  }
  return out;
}

export async function replayTransaction(
  opts: ReplayOptions,
): Promise<ReplayResult> {
  const { client, chain, txHash } = opts;
  const paceMs = opts.paceMs ?? 0;
  const pace = async () => {
    if (paceMs > 0) await sleep(paceMs);
  };
  const notes: string[] = [];

  await pace();
  const tx = await client.getTransaction({ hash: txHash });
  await pace();
  const receipt = await client.getTransactionReceipt({ hash: txHash });
  const block: bigint = receipt.blockNumber;

  if (receipt.status && receipt.status !== "success") {
    notes.push(
      `transaction status is ${receipt.status}; no balance deltas to read`,
    );
  }

  const allSwaps = collectSwaps(receipt, chain);
  if (allSwaps.length === 0) {
    throw new Error(
      `No Uniswap v4 PoolManager Swap event from ${chain.poolManager} in ${txHash}`,
    );
  }

  let selected: SwapEntry;
  if (opts.poolId) {
    const wanted = opts.poolId.toLowerCase();
    const match = allSwaps.find((s) => s.args.id.toLowerCase() === wanted);
    if (!match) {
      throw new Error(
        `Transaction has ${allSwaps.length} v4 swap(s) but none for pool ${opts.poolId}`,
      );
    }
    selected = match;
  } else {
    selected = allSwaps[0];
    if (allSwaps.length > 1) {
      notes.push(
        `transaction contains ${allSwaps.length} v4 swaps; reporting the first pool (${selected.args.id}); use --pool to choose`,
      );
    }
  }

  const args = selected.args;
  const direction: SwapDirection | null = parseSwapDirection(
    args.amount0,
    args.amount1,
  );
  if (!direction) {
    notes.push(
      `Swap amounts are not a normal one-in/one-out pair (amount0=${args.amount0}, amount1=${args.amount1})`,
    );
  }

  // --- PoolKey / hook -----------------------------------------------------
  const resolution = await resolvePoolKey({
    client,
    chain,
    poolId: args.id,
    blockNumber: block,
    txInput: tx.input,
    pace,
  });
  notes.push(...resolution.notes);
  let key = resolution.key;
  if (key && computePoolId(key).toLowerCase() !== args.id.toLowerCase()) {
    notes.push(
      "recovered PoolKey does not hash to the Swap event pool id; ignoring it",
    );
    key = null;
  }
  if (!key) {
    notes.push(
      "could not recover the PoolKey from Initialize logs, transaction calldata or PositionManager; hook and settlement unknown",
    );
  }
  const perms = key ? hookPermissions(key.hooks) : null;

  const inputCurrency =
    key && direction
      ? direction.inputIndex === 0
        ? key.currency0
        : key.currency1
      : null;
  const outputCurrency =
    key && direction
      ? direction.outputIndex === 0
        ? key.currency0
        : key.currency1
      : null;

  // --- Same-block pool-state check ---------------------------------------
  let poolStateUnchanged = false;
  let stateCheckError: string | null = null;
  const targetLogIndex = selected.log.logIndex;
  if (targetLogIndex === null || targetLogIndex === undefined) {
    stateCheckError = "receipt log has no logIndex";
  } else {
    try {
      await pace();
      const blockLogs = await client.getLogs({
        address: chain.poolManager,
        fromBlock: block,
        toBlock: block,
        topics: [null, args.id],
      });
      poolStateUnchanged = !hasEarlierPoolLog(
        blockLogs as Array<{ logIndex?: number | null }>,
        Number(targetLogIndex),
      );
      if (!poolStateUnchanged) {
        notes.push(
          "another PoolManager event for this pool was emitted earlier in the same block; block-1 is not the pool's pre-trade state, so the quote is information, not proof",
        );
      }
    } catch (e) {
      stateCheckError = errorMessage(e);
      notes.push(
        `same-block PoolManager log check failed (${stateCheckError}); treating poolStateUnchanged as false`,
      );
    }
  }

  // --- Quote at block-1 ---------------------------------------------------
  let quoted: bigint | null = null;
  let quoteError: string | null = null;
  if (key && direction && direction.amountIn > 0n) {
    const quoteBlock = block > 0n ? block - 1n : 0n;
    try {
      await pace();
      const data = encodeFunctionData({
        abi: quoterAbi,
        functionName: "quoteExactInputSingle",
        args: [
          {
            poolKey: key,
            zeroForOne: direction.zeroForOne,
            exactAmount: direction.amountIn,
            hookData: "0x",
          },
        ],
      });
      const res = await client.call({
        to: chain.v4Quoter,
        data,
        blockNumber: quoteBlock,
      });
      if (!res.data) throw new Error("empty eth_call return data");
      const decoded = decodeFunctionResult({
        abi: quoterAbi,
        functionName: "quoteExactInputSingle",
        data: res.data,
      }) as unknown as readonly [bigint, bigint];
      quoted = decoded[0];
      notes.push(
        `quoted with V4Quoter.quoteExactInputSingle at block ${quoteBlock} (amountOut in output base units)`,
      );
      notes.push(
        "quote caveats: block-1 is one block earlier (block.timestamp/number differ), the hook's own storage may have changed earlier in the block, and the quote uses hookData 0x while the real trade may pass non-empty hookData; any gap is information, not proof",
      );
    } catch (e) {
      quoteError = errorMessage(e);
      notes.push(
        `quote at block ${quoteBlock} failed: ${quoteError}. Old-block eth_call may need an archive RPC; verdict is unknown`,
      );
    }
  }

  // --- Settlement from receipt Transfer logs ------------------------------
  let settledInfo: SettledResult = {
    settled: null,
    recipient: null,
    transferCount: 0,
  };
  if (key && direction && outputCurrency) {
    if (outputCurrency.toLowerCase() === NATIVE_CURRENCY) {
      notes.push(
        "output currency is native ETH: public RPC receipts carry no ETH transfer logs and trace_* is not available, so settled is unknown",
      );
    } else {
      // Only transfers after this swap can belong to it. If the same pool is
      // swapped again later in the transaction, stop at that next swap.
      const selectedIndex = Number(selected.log.logIndex ?? -1);
      const nextSamePool = allSwaps
        .filter(
          (s) =>
            s.args.id.toLowerCase() === args.id.toLowerCase() &&
            Number(s.log.logIndex ?? -1) > selectedIndex,
        )
        .map((s) => Number(s.log.logIndex ?? -1))
        .sort((a, b) => a - b)[0];
      const transfers = receipt.logs
        .filter((l: any) => {
          const index = Number(l.logIndex ?? -1);
          return (
            index > selectedIndex &&
            (nextSamePool === undefined || index < nextSamePool)
          );
        })
        .map((l: any) => decodeTransferLog(l as RawLog))
        .filter((t: any): t is NonNullable<typeof t> => t !== null);
      const candidates = uniqueAddresses([tx.from, args.sender]);
      settledInfo = selectSettled(transfers, outputCurrency, candidates);

      // A transfer larger than the pool's own Swap-event output cannot be this
      // swap's settlement; it is an unrelated transfer in the same receipt.
      if (
        settledInfo.settled !== null &&
        direction &&
        settledInfo.settled >
          direction.eventOut + direction.eventOut / 100n + 1n
      ) {
        notes.push(
          `output-token transfers to ${settledInfo.recipient} (${settledInfo.settled}) exceed the Swap-event output (${direction.eventOut}) by more than 1%; refusing to attribute them to this pool`,
        );
        settledInfo = { settled: null, recipient: null, transferCount: 0 };
      }

      if (settledInfo.settled === null) {
        notes.push(
          `no ERC20 Transfer of output currency ${outputCurrency} attributable to tx.from or the swap sender after this swap; settled unknown (the output may have been forwarded by an intermediate contract)`,
        );
      } else {
        notes.push(
          `settled from ${settledInfo.transferCount} ERC20 Transfer log(s) of ${outputCurrency} to ${settledInfo.recipient}`,
        );
      }
    }
  }

  // --- Verdict ------------------------------------------------------------
  const comparison = compareOutcome({
    quoted,
    settled: settledInfo.settled,
    eventOut: direction?.eventOut ?? 0n,
    poolStateUnchanged,
    toleranceBps: opts.toleranceBps ?? DEFAULT_TOLERANCE_BPS,
  });
  if (
    comparison.withinTolerance &&
    comparison.gapVsQuote !== null &&
    comparison.gapVsQuote < 0n
  ) {
    notes.push(
      `settled is ${-comparison.gapVsQuote} base units below quoted, inside the ${opts.toleranceBps ?? DEFAULT_TOLERANCE_BPS} bps rounding tolerance`,
    );
  }
  if (
    settledInfo.settled !== null &&
    direction &&
    settledInfo.settled > direction.eventOut
  ) {
    notes.push(
      "settled is larger than the Swap event output; the receipt contains an extra transfer of the output token (refund or unrelated transfer)",
    );
  }
  if (perms?.hasSwapDelta) {
    notes.push(
      `hook advertises a swap-delta permission (${perms.names.join(", ")})`,
    );
  }

  return {
    txHash: txHash.toLowerCase(),
    chainId: chain.chainId,
    block: Number(block),
    poolId: args.id,
    hook: key?.hooks ?? null,
    hookFlags: perms ? { bits: perms.bits, names: perms.names } : null,
    amountIn: amount(direction?.amountIn),
    zeroForOne: direction?.zeroForOne ?? null,
    quoted: amount(quoted),
    eventOut: amount(direction?.eventOut),
    settled: amount(settledInfo.settled),
    hookTakeFromEvent: amount(comparison.hookTakeFromEvent),
    gapVsQuote: amount(comparison.gapVsQuote),
    gapBps: comparison.gapBps,
    poolStateUnchanged,
    verdict: comparison.verdict,
    notes,
    poolKey: key,
    poolKeySource: resolution.source,
    inputCurrency,
    outputCurrency,
    fee: key?.fee ?? null,
    tickSpacing: key?.tickSpacing ?? null,
    swapSender: args.sender,
    txFrom: tx.from,
    settledRecipient: settledInfo.recipient,
    settledTransferCount:
      settledInfo.settled === null ? null : settledInfo.transferCount,
    quoteBlock: block > 0n ? Number(block - 1n) : 0,
    quoteError,
    stateCheckError,
    rpc: "",
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { parseArgs } = await import("node:util");
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      rpc: { type: "string" },
      chain: { type: "string" },
      pool: { type: "string" },
      "tolerance-bps": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help || positionals.length === 0) {
    console.log(
      "usage: bun src/replay.ts <txHash> --rpc <url> [--chain base|sepolia] [--pool <poolId>] [--tolerance-bps 0.1]",
    );
    return;
  }

  const txHash = positionals[0];
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new Error(`invalid tx hash: ${txHash}`);
  }
  const chainName = values.chain ?? "base";
  if (!isChainName(chainName)) {
    throw new Error(`unknown chain "${chainName}" (use base or sepolia)`);
  }
  const poolId = values.pool;
  if (poolId && !/^0x[0-9a-fA-F]{64}$/.test(poolId)) {
    throw new Error(`invalid pool id: ${poolId}`);
  }
  const toleranceBps = values["tolerance-bps"]
    ? Number(values["tolerance-bps"])
    : undefined;
  if (toleranceBps !== undefined && !Number.isFinite(toleranceBps)) {
    throw new Error(`invalid --tolerance-bps: ${values["tolerance-bps"]}`);
  }

  const chain = CHAINS[chainName];
  const { client, rpcUrl } = await createClient(chain, values.rpc);
  const result = await replayTransaction({
    client,
    chain,
    txHash: txHash as Hex,
    poolId: poolId as Hex | undefined,
    toleranceBps,
  });
  result.rpc = rpcHost(rpcUrl);
  console.log(JSON.stringify(result, null, 2));
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(
      JSON.stringify(
        {
          error: errorMessage(e),
          hint: "run with --help for usage",
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  });
}
