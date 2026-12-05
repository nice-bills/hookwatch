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
  decodeWithdrawalLog,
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
  /** Optional raw JSON-RPC escape hatch (used for exact topic filtering). */
  request?(args: { method: string; params: unknown[] }): Promise<any>;
}

export interface ReplayOptions {
  client: ReplayClient;
  chain: ChainConfig;
  txHash: Hex;
  /** Select a specific pool when the transaction swaps more than one. */
  poolId?: Hex;
  /** A PoolKey already recovered by the caller (skips key discovery). */
  poolKey?: PoolKey;
  /** Politeness delay before each RPC call (0 for one-off CLI use). */
  paceMs?: number;
  toleranceBps?: number;
  /**
   * A quote recorded by an earlier pass. When set, no eth_call is made and the
   * recorded value is compared against freshly read settlement. Used to
   * re-derive a scan from data already collected.
   */
  quotedOverride?: bigint | null;
  /** Output currency recorded by an earlier pass (used when the key is lost). */
  outputCurrencyOverride?: Address | null;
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
   * Why a comparable user-level payout is still unknown. Currently only
   * "quote did not reproduce" (payout above the quote by more than tolerance).
   */
  reason: string | null;
  /**
   * Pool level: the TOTAL output-token outflow from the PoolManager in this
   * swap's window, including any transfer to a third-party fee recipient.
   * This is what the pool paid, before any router or front-end fee the user
   * pays afterwards.
   */
  poolPaid: string | null;
  /**
   * Gross PoolManager output-token outflow before excluding the hook's own
   * take (and anything the hook forwards that take to). `poolPaid` is this
   * total minus those excluded transfers.
   */
  poolGrossPaid: string | null;
  /** Addresses whose PoolManager outflow was excluded from `poolPaid`. */
  poolExcludedTo: string[] | null;
  poolGapVsQuote: string | null;
  poolGapBps: number | null;
  poolVerdict: Verdict;
  poolReason: string | null;
  poolTransferCount: number | null;
  /** The individual PoolManager output transfers, so the total is auditable. */
  poolPayouts: Array<{ to: string; value: string; counted: boolean }> | null;
  /**
   * Native-ETH output only: the amount of WETH unwrapped in the receipt after
   * this swap (WETH9 `Withdrawal` logs). Information only: the ETH recipient
   * is not observable, so the verdict remains unknown.
   */
  nativeUnwrapped: string | null;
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
  /** The quote reverted (a contract answer), not an endpoint failure. */
  quoteReverted: boolean;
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

/**
 * Fetch every PoolManager log for one pool in one block.
 *
 * The raw `topics: [null, poolId]` filter is sent verbatim when the client
 * supports `request` (the viem `getLogs` action ignores a `topics` argument).
 * Public RPCs sometimes ignore the second topic too, so the result is filtered
 * client-side by topic1. This makes `poolStateUnchanged` a per-pool check
 * instead of "any PoolManager event anywhere in the block".
 */
async function fetchPoolBlockLogs(
  client: ReplayClient,
  chain: ChainConfig,
  block: bigint,
  poolId: Hex,
): Promise<Array<{ logIndex?: number | null; topics?: readonly Hex[] }>> {
  let logs: any[];
  if (typeof client.request === "function") {
    const blockHex = `0x${block.toString(16)}`;
    logs = await client.request({
      method: "eth_getLogs",
      params: [
        {
          address: chain.poolManager,
          topics: [null, poolId],
          fromBlock: blockHex,
          toBlock: blockHex,
        },
      ],
    });
  } else {
    logs = [
      ...(await client.getLogs({
        address: chain.poolManager,
        fromBlock: block,
        toBlock: block,
        topics: [null, poolId],
      })),
    ];
  }
  const wanted = poolId.toLowerCase();
  return logs
    .filter((l) => {
      const topic1 = l?.topics?.[1];
      // A fixture log without topics represents a pool event; keep it.
      if (topic1 === undefined || topic1 === null) return true;
      return String(topic1).toLowerCase() === wanted;
    })
    .map((l) => ({
      ...l,
      logIndex:
        l?.logIndex === null || l?.logIndex === undefined
          ? l.logIndex
          : Number(l.logIndex),
    }));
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
  const receipt = await client.getTransactionReceipt({ hash: txHash });
  const block: bigint = receipt.blockNumber;

  // The transaction itself is only needed for its calldata (key recovery) and
  // the final user address. When the caller already has the PoolKey we can
  // skip it and read the same address from the receipt.
  let tx: any = null;
  if (!opts.poolKey) {
    await pace();
    tx = await client.getTransaction({ hash: txHash });
  }
  const txFrom: string | null = tx?.from ?? receipt.from ?? null;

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
  let key: PoolKey | null = null;
  let poolKeySource = "caller";
  if (opts.poolKey) {
    if (computePoolId(opts.poolKey).toLowerCase() === args.id.toLowerCase()) {
      key = opts.poolKey;
    } else {
      notes.push(
        "caller-supplied PoolKey does not hash to the Swap event pool id; ignoring it",
      );
    }
  }
  if (!key) {
    const resolution = await resolvePoolKey({
      client,
      chain,
      poolId: args.id,
      blockNumber: block,
      txInput: tx?.input,
      pace,
    });
    notes.push(...resolution.notes);
    key = resolution.key;
    poolKeySource = resolution.source;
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
  }
  const perms = key ? hookPermissions(key.hooks) : null;

  const inputCurrency =
    key && direction
      ? direction.inputIndex === 0
        ? key.currency0
        : key.currency1
      : null;
  const outputCurrency =
    opts.outputCurrencyOverride ??
    (key && direction
      ? direction.outputIndex === 0
        ? key.currency0
        : key.currency1
      : null);

  // --- Same-block pool-state check ---------------------------------------
  let poolStateUnchanged = false;
  let stateCheckError: string | null = null;
  const targetLogIndex = selected.log.logIndex;
  if (targetLogIndex === null || targetLogIndex === undefined) {
    stateCheckError = "receipt log has no logIndex";
  } else {
    try {
      await pace();
      const blockLogs = await fetchPoolBlockLogs(client, chain, block, args.id);
      poolStateUnchanged = !hasEarlierPoolLog(
        blockLogs,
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
  let quoteReverted = false;
  if (opts.quotedOverride !== undefined) {
    quoted = opts.quotedOverride;
    if (quoted !== null) {
      notes.push(
        `reused the quote recorded by the earlier pass at block ${block > 0n ? block - 1n : 0n}; no eth_call was made in this pass`,
      );
    }
  } else if (key && direction && direction.amountIn > 0n) {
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
      if (!res.data || res.data === "0x") {
        throw new Error(
          "eth_call returned no data (the quote reverted or the hook rejected the empty hookData)",
        );
      }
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
      quoteReverted = /returned no data|execution reverted|revert/i.test(
        quoteError,
      );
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
  let nativeUnwrapped: bigint | null = null;
  let poolPaid: bigint | null = null;
  let poolGrossPaid: bigint | null = null;
  let poolTransferCount: number | null = null;
  let poolPayouts: Array<{ to: string; value: string; counted: boolean }> | null =
    null;
  let poolExcludedTo: string[] | null = null;
  if (direction && outputCurrency) {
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
    const windowLogs = receipt.logs.filter((l: any) => {
      const index = Number(l.logIndex ?? -1);
      return (
        index > selectedIndex &&
        (nextSamePool === undefined || index < nextSamePool)
      );
    });
    const transfers = windowLogs
      .map((l: any) => decodeTransferLog(l as RawLog))
      .filter((t: any): t is NonNullable<typeof t> => t !== null);

    if (outputCurrency.toLowerCase() === NATIVE_CURRENCY) {
      notes.push(
        "output currency is native ETH: public RPC receipts carry no ETH transfer logs and trace_* is not available, so settled is unknown",
      );
      // Best effort: a router that unwraps WETH calls WETH9.withdraw, which
      // emits Withdrawal(src, wad) (not a Transfer to 0x0). That shows how
      // much WETH was unwrapped, not who received the ETH, so it stays
      // information only and cannot turn the verdict into clean/shortfall.
      const weth = chain.wrappedNative.toLowerCase();
      let withdrawn = 0n;
      let withdrawCount = 0;
      for (const l of windowLogs) {
        const w = decodeWithdrawalLog(l as RawLog);
        if (w && w.token.toLowerCase() === weth) {
          withdrawn += w.wad;
          withdrawCount++;
        }
      }
      if (withdrawn > 0n) {
        nativeUnwrapped = withdrawn;
        notes.push(
          `native output: ${withdrawn} WETH was unwrapped after this swap in ${withdrawCount} WETH9 Withdrawal log(s); the ETH recipient is not observable from receipt logs, so this stays information only`,
        );
      }
    } else {
      const candidates = uniqueAddresses(
        [txFrom, args.sender].filter((a): a is string => Boolean(a)),
      );
      settledInfo = selectSettled(transfers, outputCurrency, candidates);

      // The Swap event is the pool's own accounting. If the PoolManager did
      // not actually transfer that much of the output token after the swap,
      // the difference was settled internally (ERC-6909 claims, an existing
      // PoolManager balance, or a claim-based take). Such a trade has no
      // observable ERC20 settlement and must not become a false shortfall.
      const pm = chain.poolManager.toLowerCase();
      const hookAddress = key?.hooks?.toLowerCase() ?? null;
      // A hook that takes its fee through a PoolManager `take` to itself is
      // part of the caller-requested split, not pool output. The same holds
      // for an address the hook forwards that output to in this swap window.
      // Counting them as "pool paid" turns a measured shortfall into "quote
      // did not reproduce".
      const excludedRecipients = new Set<string>();
      if (hookAddress) {
        excludedRecipients.add(hookAddress);
        for (const t of transfers) {
          if (
            t.token.toLowerCase() === outputCurrency.toLowerCase() &&
            t.from.toLowerCase() === hookAddress
          ) {
            excludedRecipients.add(t.to.toLowerCase());
          }
        }
      }
      let poolGross = 0n;
      let poolGrossCount = 0;
      let poolNet = 0n;
      let poolNetCount = 0;
      const excludedPaidTo = new Set<string>();
      const poolPayoutList: Array<{
        to: string;
        value: string;
        counted: boolean;
      }> = [];
      for (const t of transfers) {
        if (
          t.token.toLowerCase() !== outputCurrency.toLowerCase() ||
          t.from.toLowerCase() !== pm
        ) {
          continue;
        }
        const counted = !excludedRecipients.has(t.to.toLowerCase());
        poolGross += t.value;
        poolGrossCount++;
        if (counted) {
          poolNet += t.value;
          poolNetCount++;
        } else {
          excludedPaidTo.add(t.to.toLowerCase());
        }
        poolPayoutList.push({
          to: t.to,
          value: t.value.toString(),
          counted,
        });
      }
      if (
        direction &&
        poolGross > 0n &&
        poolGross * 100n < direction.eventOut * 99n
      ) {
        notes.push(
          `PoolManager transferred only ${poolGross} of the ${direction.eventOut} Swap-event output after this swap; the rest was not an ERC20 transfer (likely ERC-6909 claim or internal balance), so settlement is not attributable`,
        );
        settledInfo = { settled: null, recipient: null, transferCount: 0 };
      }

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

      // Pool level: the TOTAL output-token outflow from the PoolManager in
      // this swap's window, minus the hook's own take (transfers to the hook
      // itself and to addresses it forwards that take to). Third-party fee
      // transfers the caller, router, aggregator or front-end asked for stay
      // in: that is what the pool paid. User level above is what reached the
      // user.
      const excluded = poolGross - poolNet;
      poolPaid = poolGross > 0n ? poolNet : null;
      poolGrossPaid = poolGross > 0n ? poolGross : null;
      poolTransferCount = poolPaid === null ? null : poolNetCount;
      poolPayouts = poolGross > 0n ? poolPayoutList : null;
      poolExcludedTo = excluded > 0n ? [...excludedPaidTo] : null;
      if (excluded > 0n) {
        notes.push(
          `pool level: excluded ${excluded} of the PoolManager outflow paid to the hook itself or an address it forwards to (${[...excludedPaidTo].join(", ")}); that is the hook's own take and counts against the quote, not as pool output`,
        );
      }
      if (poolPaid !== null && direction && direction.eventOut > 0n) {
        // The attribution guard uses the GROSS outflow: the question is
        // whether the PoolManager moved the Swap-event output at all.
        if (poolGross * 100n < direction.eventOut * 99n) {
          notes.push(
            `PoolManager paid only ${poolGross} of the ${direction.eventOut} Swap-event output in output-token transfers; the rest was settled internally (ERC-6909 claim or existing balance), so the pool-level payout is not attributable`,
          );
          poolPaid = null;
          poolTransferCount = null;
          poolPayouts = null;
          poolExcludedTo = null;
        } else if (
          poolGross >
          direction.eventOut + direction.eventOut / 100n + 1n
        ) {
          notes.push(
            `PoolManager output-token transfers (${poolGross}) exceed the Swap-event output (${direction.eventOut}) by more than 1%; refusing to attribute them to this pool`,
          );
          poolPaid = null;
          poolTransferCount = null;
          poolPayouts = null;
          poolExcludedTo = null;
        }
      }
      if (poolPaid !== null) {
        const excludedNote =
          excluded > 0n
            ? `; ${excluded} paid to the hook or its forward recipients is excluded, leaving ${poolPaid} as pool paid`
            : "";
        notes.push(
          `pool level: total PoolManager outflow of ${outputCurrency} was ${poolGross} in ${poolGrossCount} Transfer log(s)${excludedNote}, before any later router or front-end fee`,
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
  if (comparison.reason === "quote did not reproduce") {
    notes.push(
      `settled is ${comparison.gapVsQuote} base units above quoted (${comparison.gapBps} bps), more than the ${opts.toleranceBps ?? DEFAULT_TOLERANCE_BPS} bps tolerance: the quote did not reproduce this trade, so the verdict is unknown (this can also hide a take)`,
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

  // --- Pool-level verdict -------------------------------------------------
  const poolComparison = compareOutcome({
    quoted,
    settled: poolPaid,
    eventOut: direction?.eventOut ?? 0n,
    poolStateUnchanged,
    toleranceBps: opts.toleranceBps ?? DEFAULT_TOLERANCE_BPS,
  });
  if (poolComparison.reason === "quote did not reproduce") {
    notes.push(
      `pool level: the PoolManager paid ${poolComparison.gapVsQuote} base units above quoted (${poolComparison.gapBps} bps); the quote did not reproduce this trade, so the pool-level verdict is unknown`,
    );
  }
  if (
    poolComparison.verdict === "shortfall" &&
    poolComparison.gapVsQuote !== null
  ) {
    notes.push(
      `pool level: the PoolManager paid ${-poolComparison.gapVsQuote} base units below quoted (${poolComparison.gapBps} bps)`,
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
    reason: comparison.reason,
    poolPaid: amount(poolPaid),
    poolGrossPaid: amount(poolGrossPaid),
    poolExcludedTo,
    poolGapVsQuote: amount(poolComparison.gapVsQuote),
    poolGapBps: poolComparison.gapBps,
    poolVerdict: poolComparison.verdict,
    poolReason: poolComparison.reason,
    poolTransferCount,
    poolPayouts,
    nativeUnwrapped: amount(nativeUnwrapped),
    poolStateUnchanged,
    verdict: comparison.verdict,
    notes,
    poolKey: key,
    poolKeySource,
    inputCurrency,
    outputCurrency,
    fee: key?.fee ?? null,
    tickSpacing: key?.tickSpacing ?? null,
    swapSender: args.sender,
    txFrom,
    settledRecipient: settledInfo.recipient,
    settledTransferCount:
      settledInfo.settled === null ? null : settledInfo.transferCount,
    quoteBlock: block > 0n ? Number(block - 1n) : 0,
    quoteError,
    quoteReverted,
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
