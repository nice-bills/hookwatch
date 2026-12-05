#!/usr/bin/env bun
/**
 * Wide Uniswap v4 hook scan on Base.
 *
 *   bun src/scan-wide.ts --chain base --blocks 50000 --per-hook 5
 *
 * Produces the published number:
 *   "of N hooks with real trades on Base, X settled worse than quoted,
 *    Y settled clean, Z could not be checked"
 *
 * Only free public RPCs (rotated on rate limits) and read-only calls:
 * eth_blockNumber, eth_getLogs, eth_getTransactionByHash,
 * eth_getTransactionReceipt and eth_call. No keys, no traces, no writes.
 *
 * The result is information, not proof. See docs/base-scan.md and
 * forensics/NOTES.md for the caveats.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Address, Hex } from "viem";
import { CHAINS, isChainName, NATIVE_CURRENCY, type ChainConfig } from "./chains";
import { errorMessage } from "./client";
import { RpcPool, FREE_BASE_RPCS } from "./rpc";
import {
  computePoolId,
  decodeInitializeLog,
  decodeSwapLog,
  findPoolKeyInCalldata,
  compareOutcome,
  DEFAULT_TOLERANCE_BPS,
  gapsAgree,
  hookPermissions,
  INITIALIZE_TOPIC,
  SWAP_TOPIC,
  type PoolKey,
  type RawLog,
} from "./decode";
import { positionManagerAbi } from "./abi";
import { replayTransaction } from "./replay";
import {
  buildCandidates,
  headline,
  pickHookSamples,
  poolHeadline,
  summarizeHooks,
  type HookCandidate,
  type SwapCheck,
  type WideSwap,
} from "./wide";

function intOption(
  value: string | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`invalid ${name}: ${value}`);
  }
  return Math.floor(n);
}

const MULTICALL3 =
  "0xcA11bde05977b3631167028862bE2a173976CA11" as Address;

const CAVEATS = [  "Information, not proof: this replays a real trade against V4Quoter at block-1, it does not run the on-chain ShortfallProof.",
  "The pool state at block-1 is only the trade's pre-state when no earlier PoolManager event touched the same pool in that block (poolStateUnchanged). That check is per pool; it does not see other pools sharing the hook.",
  "The hook's own storage, block.timestamp and block.number can differ at block-1, and the quote always passes hookData 0x while the real trade may pass non-empty hookData.",
  "A payout above the quote by more than the tolerance is labelled unknown ('quote did not reproduce'), not clean: a replay that does not reproduce the trade could also mask a take.",
  "User level is the ERC20 settlement read from Transfer logs. Pool level is the TOTAL output-token outflow from the PoolManager in the swap's window, including a transfer to a third-party fee recipient. A fee paid after the pool therefore separates the two numbers. Multi-hop, split routes, aggregator fees, refunds, token taxes and ERC-6909 claims can distort settlement; suspicious over-counts are labelled unknown instead of shortfall.",
  "A hook that takes its cut through an ERC-6909 claim rather than an ERC20 Transfer is labelled could-not-check, because the pool outflow is not attributable. That is a conservative miss, not a clean result.",
  "Native-ETH output has no ETH Transfer log. A WETH9 Withdrawal after the swap is decoded and reported as information only; raw ETH sent by the PoolManager emits no log at all, and the final ETH recipient is not observable.",
  "Exact-output swaps are not detected; the replay always quotes the amount actually paid in. Hooks that require specific hookData may revert and stay unknown.",
];

interface CheckResult {
  hook: string;
  poolId: string;
  txHash: string;
  block: number;
  verdict: "clean" | "shortfall" | "unknown";
  quoted: string | null;
  settled: string | null;
  eventOut: string | null;
  gapVsQuote: string | null;
  gapBps: number | null;
  /** Why the user-level payout is still unknown ("quote did not reproduce"). */
  reason: string | null;
  poolPaid: string | null;
  /** Gross PoolManager outflow before excluding the hook's own take. */
  poolGrossPaid: string | null;
  /** Addresses whose outflow was excluded from poolPaid. */
  poolExcludedTo: string[] | null;
  poolGapVsQuote: string | null;
  poolGapBps: number | null;
  poolVerdict: "clean" | "shortfall" | "unknown";
  poolReason: string | null;
  poolTransferCount: number | null;
  poolPayouts:
    | Array<{ to: string; value: string; counted?: boolean }>
    | null;
  nativeUnwrapped: string | null;
  outputCurrency: string | null;
  poolStateUnchanged: boolean | null;
  firstInBlock: boolean;
  poolKeySource: string | null;
  quoteError: string | null;
  quoteReverted: boolean;
  stateCheckError: string | null;
  settledRecipient: string | null;
  settledTransferCount: number | null;
  notes: string[];
  error?: string;
  /** How this pass obtained the quote (re-derivation only). */
  quoteSource?: "fresh" | "recorded" | "none";
  /** A shortfall that did not reproduce on both re-checks. */
  unconfirmed?: boolean;
  /** A pool-level shortfall that did not reproduce on both re-checks. */
  poolUnconfirmed?: boolean;
}

function unknownReason(r: CheckResult): string {
  if (r.error) return "replay-failed";
  if (r.quoteError) return r.quoteReverted ? "quote-reverted" : "quote-failed";
  if (r.reason === "quote did not reproduce") return "quote-did-not-reproduce";
  if (r.outputCurrency?.toLowerCase() === NATIVE_CURRENCY)
    return "native-eth-output";
  if (r.poolStateUnchanged === false)
    return "earlier-pool-event-in-block";
  if (r.settled === null) return "settlement-not-attributable";
  return "other";
}

function poolUnknownReason(r: CheckResult): string {
  if (r.error) return "replay-failed";
  if (r.quoteError || r.quoted === null)
    return r.quoteReverted ? "quote-reverted" : "quote-failed";
  if (r.poolReason === "quote did not reproduce")
    return "quote-did-not-reproduce";
  if (r.outputCurrency?.toLowerCase() === NATIVE_CURRENCY)
    return "native-eth-output";
  if (r.poolStateUnchanged === false)
    return "earlier-pool-event-in-block";
  if (r.poolPaid === null) return "pool-payout-not-attributable";
  return "other";
}

/**
 * Fetch many transactions in one JSON-RPC batch. Key recovery from calldata
 * needs the transaction input for hundreds of pools; one HTTP round trip per
 * transaction is the slowest part of the scan by far.
 */
async function fetchTransactionsBatch(
  chain: ChainConfig,
  hashes: string[],
  urls: string[],
): Promise<Map<string, any>> {
  const out = new Map<string, any>();
  if (hashes.length === 0) return out;
  const body = hashes.map((hash, i) => ({
    jsonrpc: "2.0",
    id: i,
    method: "eth_getTransactionByHash",
    params: [hash],
  }));
  const endpoints = [
    ...urls,
    chain.rpcUrl,
    ...chain.fallbackRpcUrls,
    ...FREE_BASE_RPCS,
  ].filter((url, i, all) => all.indexOf(url) === i);
  for (const url of endpoints) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) continue;
      const json: any = await res.json();
      if (!Array.isArray(json)) continue;
      for (const item of json) {
        if (item?.result?.hash) {
          out.set(String(item.result.hash).toLowerCase(), item.result);
        }
      }
      if (out.size > 0) return out;
    } catch {
      // try the next endpoint
    }
  }
  return out;
}

/**
 * Resolve PoolKeys by walking PoolManager.Initialize history in 50k-block
 * ranges, newest first, with a small worker pool. publicnode is the only free
 * endpoint with a 50k-block eth_getLogs range, so this is deliberately
 * concurrent but bounded; a failed range is retried once at the end.
 */
async function resolveFromInitializeHistory(
  pool: RpcPool,
  chain: ChainConfig,
  toBlock: bigint,
  initFrom: bigint,
  unresolved: Set<string>,
  keys: Map<string, PoolKey>,
  keySources: Map<string, string>,
  workers: number,
  retryFailed: boolean,
): Promise<number> {
  const ranges: Array<[bigint, bigint]> = [];
  for (let to = toBlock; to >= initFrom; to -= 50_000n) {
    const start = to - 49_999n < initFrom ? initFrom : to - 49_999n;
    ranges.push([start, to]);
    if (start === initFrom) break;
  }
  console.error(
    `[wide] Initialize history: ${ranges.length} x 50k-block ranges, ${workers} workers`,
  );

  let cursor = 0;
  let done = 0;
  let resolved = 0;
  let stop = false;
  let archiveBlocked = false;
  let cooldownUntil = 0;
  const failed: Array<[bigint, bigint]> = [];

  const absorb = (logs: any[]): void => {
    for (const log of logs) {
      const event = decodeInitializeLog(log as RawLog);
      if (!event) continue;
      const id = event.id.toLowerCase();
      if (!unresolved.has(id)) continue;
      const key: PoolKey = {
        currency0: event.currency0,
        currency1: event.currency1,
        fee: event.fee,
        tickSpacing: event.tickSpacing,
        hooks: event.hooks,
      };
      if (computePoolId(key).toLowerCase() !== id) continue;
      keys.set(id, key);
      keySources.set(id, "PoolManager.Initialize history");
      unresolved.delete(id);
      resolved++;
    }
  };

  async function worker(): Promise<void> {
    while (!stop) {
      const index = cursor++;
      if (index >= ranges.length) return;
      const [start, end] = ranges[index];
      if (cooldownUntil > Date.now()) {
        await new Promise((r) => setTimeout(r, cooldownUntil - Date.now()));
      }
      try {
        const logs = await pool.getLogsRange(
          chain.poolManager,
          [INITIALIZE_TOPIC],
          start,
          end,
          { chunkBlocks: 50_000n, maxDepth: 0 },
        );
        absorb(logs);
      } catch (e) {
        const message = errorMessage(e).toLowerCase();
        if (message.includes("archive requests require")) {
          archiveBlocked = true;
          stop = true;
          console.error(
            `[wide] history stopped at block ${end}: free publicnode no longer serves archived logs older than this (${errorMessage(e)})`,
          );
          return;
        }
        failed.push([start, end]);
        // Back off once for the whole worker pool; publicnode starts
        // rejecting 50k-block ranges after a burst.
        cooldownUntil = Date.now() + 1_500;
      }
      done++;
      if (done % 50 === 0) {
        console.error(
          `[wide] history ${done}/${ranges.length}, resolved ${resolved}, unresolved ${unresolved.size}, failed ranges ${failed.length}`,
        );
      }
      if (unresolved.size === 0) {
        stop = true;
        return;
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.max(1, workers) }, () => worker()),
  );

  // Retry failed ranges with splitting enabled; this is rare and sequential.
  // If the provider stopped serving archived logs, retrying older ranges is
  // pointless and would just hammer it.
  for (const [start, end] of retryFailed && !archiveBlocked ? failed : []) {
    if (unresolved.size === 0) break;
    try {
      const logs = await pool.getLogsRange(
        chain.poolManager,
        [INITIALIZE_TOPIC],
        start,
        end,
        { chunkBlocks: 50_000n, maxDepth: 6 },
      );
      absorb(logs);
    } catch {
      // leave those pools unresolved and report the count
    }
  }
  console.error(
    `[wide] history done: resolved ${resolved}, unresolved ${unresolved.size}, failed ranges ${failed.length}${archiveBlocked ? " (free archive boundary hit; older pools stay unresolved)" : ""}`,
  );
  return resolved;
}

/** Counts for hooks whose address advertises a swap-delta permission. */
function swapDeltaSummary(
  summaries: Array<{ hook: string; status: string; poolStatus: string }>,
): {
  hooks: number;
  user: { shortfall: number; clean: number; unknown: number };
  pool: { shortfall: number; clean: number; unknown: number };
} {
  const delta = summaries.filter(
    (h) => hookPermissions(h.hook as Address).hasSwapDelta,
  );
  const count = (level: "status" | "poolStatus", value: string) =>
    delta.filter((h) => h[level] === value).length;
  return {
    hooks: delta.length,
    user: {
      shortfall: count("status", "shortfall"),
      clean: count("status", "clean"),
      unknown: count("status", "unknown"),
    },
    pool: {
      shortfall: count("poolStatus", "shortfall"),
      clean: count("poolStatus", "clean"),
      unknown: count("poolStatus", "unknown"),
    },
  };
}

/**
 * Re-run every confirmed shortfall and require the SAME GAP, not just the same
 * verdict. Two runs can both report "shortfall" while measuring different
 * amounts; that is not a reproduction. A recheck only confirms when its
 * level's gap agrees with the first run inside the same bps tolerance.
 *
 * User-level and pool-level shortfalls are re-checked independently: a swap
 * can be short at pool level while the user got the quote (or the other way
 * round), so re-checking only when the user level is short would leave a
 * pool-level shortfall uncorroborated.
 */
export async function recheckShortfalls(
  checks: CheckResult[],
  recheckCount: number,
  toleranceBps: number,
  run: (check: CheckResult) => Promise<any>,
): Promise<any[]> {
  const records: any[] = [];

  const recheckOne = async (
    check: CheckResult,
    level: "user" | "pool",
  ): Promise<void> => {
    const firstGapSource =
      level === "user" ? check.gapVsQuote : check.poolGapVsQuote;
    const firstGap =
      firstGapSource === null ? null : BigInt(firstGapSource);
    const firstQuoted = check.quoted === null ? null : BigInt(check.quoted);
    const record: any = {
      level,
      hook: check.hook,
      poolId: check.poolId,
      txHash: check.txHash,
      block: check.block,
      toleranceBps,
      firstResult:
        level === "user"
          ? {
              verdict: check.verdict,
              gapVsQuote: check.gapVsQuote,
              gapBps: check.gapBps,
              poolPaid: check.poolPaid,
            }
          : {
              poolVerdict: check.poolVerdict,
              poolGapVsQuote: check.poolGapVsQuote,
              poolGapBps: check.poolGapBps,
              poolPaid: check.poolPaid,
              poolGrossPaid: check.poolGrossPaid ?? null,
            },
      attempts: [],
      confirmed: true,
    };
    for (let k = 0; k < recheckCount; k++) {
      try {
        const result = await run(check);
        const gapSource =
          level === "user" ? result.gapVsQuote : result.poolGapVsQuote;
        const verdict =
          level === "user" ? result.verdict : result.poolVerdict;
        const gap = gapSource === null ? null : BigInt(gapSource);
        const gapDiffBps =
          gap !== null && firstGap !== null && firstQuoted !== null
            ? Number(((gap - firstGap) * 1_000_000n) / firstQuoted) / 100
            : null;
        const reproduced =
          gap !== null &&
          firstGap !== null &&
          firstQuoted !== null &&
          verdict === "shortfall" &&
          gapsAgree(firstGap, gap, firstQuoted, toleranceBps);
        record.attempts.push({
          verdict,
          gapVsQuote: gapSource,
          gapBps:
            level === "user" ? result.gapBps : result.poolGapBps,
          gapDiffBps,
          reproduced,
          quoteError: result.quoteError,
          quoteSource: result.recheckQuoteSource ?? "fresh",
          poolStateUnchanged: result.poolStateUnchanged,
        });
        if (!reproduced) record.confirmed = false;
      } catch (e) {
        record.attempts.push({
          verdict: "unknown",
          error: errorMessage(e),
          reproduced: false,
        });
        record.confirmed = false;
      }
    }
    if (!record.confirmed) {
      if (level === "user") check.unconfirmed = true;
      else check.poolUnconfirmed = true;
    }
    records.push(record);
  };

  for (const check of checks) {
    if (check.verdict === "shortfall") await recheckOne(check, "user");
    if (check.poolVerdict === "shortfall") await recheckOne(check, "pool");
  }
  return records;
}

/**
 * Re-derive the published JSON from a previous run, re-replaying only the swaps
 * that run already sampled. No Swap-log block scan, no 75k-block refetch.
 *
 * The original collection pass's shape (block range, pools seen, key-source
 * counts) is carried over as recorded fact. Everything the headline uses is
 * recomputed here: verdicts, both settlement levels, rechecks and totals.
 */
async function rescanFromJson(opts: {
  sourcePath: string;
  outPath: string;
  chain: ChainConfig;
  pool: RpcPool;
  replayClient: any;
  recheckCount: number;
  concurrency: number;
  toleranceBps: number;
}): Promise<void> {
  const source = JSON.parse(readFileSync(opts.sourcePath, "utf8"));
  const sourceResults: any[] = source.results ?? [];
  const hookList: string[] = (source.hooks ?? []).map((h: any) => h.hook);
  if (sourceResults.length === 0) {
    throw new Error(`no results in ${opts.sourcePath}`);
  }
  console.error(
    `[wide] re-derive: ${sourceResults.length} already-sampled swaps across ${hookList.length} hooks; no block scan`,
  );

  const firstTxByPool = new Map<string, string>();
  for (const r of sourceResults) {
    if (!firstTxByPool.has(r.poolId)) firstTxByPool.set(r.poolId, r.txHash);
  }

  // Recover PoolKeys for the sampled pools only: swap calldata first, then
  // PositionManager.poolKeys. This is key recovery, not a log scan.
  const keys = new Map<string, PoolKey>();
  const txs = new Map<string, any>();
  const hashes = [...new Set(firstTxByPool.values())];
  for (let i = 0; i < hashes.length; i += 50) {
    const batch = await fetchTransactionsBatch(
      opts.chain,
      hashes.slice(i, i + 50),
      [],
    );
    for (const [hash, tx] of batch) txs.set(hash, tx);
  }
  let keysFromCalldata = 0;
  for (const [id, hash] of firstTxByPool) {
    const tx = txs.get(hash.toLowerCase());
    if (!tx) continue;
    const key = findPoolKeyInCalldata(tx.input, id as Hex);
    if (key && computePoolId(key).toLowerCase() === id) {
      keys.set(id, key);
      keysFromCalldata++;
    }
  }
  let keysFromPositionManager = 0;
  const remaining = [...firstTxByPool.keys()].filter((id) => !keys.has(id));
  for (let i = 0; i < remaining.length; i += 100) {
    const ids = remaining.slice(i, i + 100);
    try {
      const results: any[] = await opts.pool.multicall({
        multicallAddress: MULTICALL3,
        allowFailure: true,
        contracts: ids.map((id) => ({
          address: opts.chain.positionManager,
          abi: positionManagerAbi,
          functionName: "poolKeys",
          args: [id.slice(0, 52) as Hex],
        })),
      });
      results.forEach((res, j) => {
        if (res?.status !== "success") return;
        const arr = res.result as readonly [
          Address,
          Address,
          number,
          number,
          Address,
        ];
        if (!arr || Number(arr[3]) === 0) return;
        const key: PoolKey = {
          currency0: arr[0],
          currency1: arr[1],
          fee: Number(arr[2]),
          tickSpacing: Number(arr[3]),
          hooks: arr[4],
        };
        if (computePoolId(key).toLowerCase() !== ids[j]) return;
        keys.set(ids[j], key);
        keysFromPositionManager++;
      });
    } catch (e) {
      console.error(
        `[wide] re-derive PositionManager batch failed: ${errorMessage(e)}`,
      );
    }
  }
  const keysUnresolved = [...firstTxByPool.keys()].filter(
    (id) => !keys.has(id),
  ).length;
  console.error(
    `[wide] re-derive keys: calldata ${keysFromCalldata}, PositionManager ${keysFromPositionManager}, unresolved ${keysUnresolved}`,
  );

  const stats = { fresh: 0, recorded: 0, offline: 0 };
  const checks: CheckResult[] = [];
  let cursor = 0;
  let done = 0;

  const baseOf = (r: any) => ({
    hook: r.hook,
    poolId: r.poolId,
    txHash: r.txHash,
    block: r.block,
    firstInBlock: Boolean(r.firstInBlock),
    outputCurrency: r.outputCurrency ?? null,
    // Keep the original run's key provenance instead of labelling every
    // replayed swap "caller".
    poolKeySource: r.poolKeySource ?? null,
  });

  function toCheck(
    base: ReturnType<typeof baseOf>,
    result: any,
    quoteSource: "fresh" | "recorded",
  ): CheckResult {
    return {
      ...base,
      outputCurrency: result.outputCurrency ?? base.outputCurrency,
      verdict: result.verdict,
      quoted: result.quoted,
      settled: result.settled,
      eventOut: result.eventOut,
      gapVsQuote: result.gapVsQuote,
      gapBps: result.gapBps,
      reason: result.reason,
      poolPaid: result.poolPaid,
      poolGrossPaid: result.poolGrossPaid ?? null,
      poolExcludedTo: result.poolExcludedTo ?? null,
      poolGapVsQuote: result.poolGapVsQuote,
      poolGapBps: result.poolGapBps,
      poolVerdict: result.poolVerdict,
      poolReason: result.poolReason,
      poolTransferCount: result.poolTransferCount,
      poolPayouts: result.poolPayouts ?? null,
      nativeUnwrapped: result.nativeUnwrapped,
      poolStateUnchanged: result.poolStateUnchanged,
      quoteError: result.quoteError,
      quoteReverted: result.quoteReverted ?? false,
      stateCheckError: result.stateCheckError,
      settledRecipient: result.settledRecipient,
      settledTransferCount: result.settledTransferCount,
      notes: result.notes,
      quoteSource,
    };
  }

  function offlineCheck(
    base: ReturnType<typeof baseOf>,
    r: any,
    error: string,
  ): CheckResult {
    const quoted =
      r.quoted === null || r.quoted === undefined ? null : BigInt(r.quoted);
    const settled =
      r.settled === null || r.settled === undefined ? null : BigInt(r.settled);
    const eventOut =
      r.eventOut === null || r.eventOut === undefined ? 0n : BigInt(r.eventOut);
    const cmp = compareOutcome({
      quoted,
      settled,
      eventOut,
      poolStateUnchanged: Boolean(r.poolStateUnchanged),
      toleranceBps: opts.toleranceBps,
    });
    return {
      ...base,
      verdict: cmp.verdict,
      quoted: r.quoted ?? null,
      settled: r.settled ?? null,
      eventOut: r.eventOut ?? null,
      gapVsQuote: cmp.gapVsQuote === null ? null : cmp.gapVsQuote.toString(),
      gapBps: cmp.gapBps,
      reason: cmp.reason,
      // Without a receipt this pass the pool-level payout is not observable.
      poolPaid: null,
      poolGrossPaid: null,
      poolExcludedTo: null,
      poolGapVsQuote: null,
      poolGapBps: null,
      poolVerdict: "unknown",
      poolReason: null,
      poolTransferCount: null,
      poolPayouts: null,
      nativeUnwrapped: r.nativeUnwrapped ?? null,
      poolStateUnchanged:
        typeof r.poolStateUnchanged === "boolean"
          ? r.poolStateUnchanged
          : null,
      quoteError: r.quoteError ?? null,
      quoteReverted: Boolean(r.quoteReverted),
      stateCheckError: null,
      settledRecipient: r.settledRecipient ?? null,
      settledTransferCount: r.settledTransferCount ?? null,
      notes: r.notes ?? [],
      error,
      quoteSource: "none",
    };
  }

  async function deriveOne(r: any): Promise<CheckResult> {
    const base = baseOf(r);
    const key = keys.get(r.poolId);
    const storedQuoted =
      r.quoted === null || r.quoted === undefined ? null : BigInt(r.quoted);
    const storedOutput = r.outputCurrency
      ? (r.outputCurrency as Address)
      : null;
    try {
      const res = await replayTransaction({
        client: opts.replayClient,
        chain: opts.chain,
        txHash: r.txHash as Hex,
        poolId: r.poolId as Hex,
        poolKey: key,
        toleranceBps: opts.toleranceBps,
      });
      if (res.quoted === null && storedQuoted !== null) {
        throw new Error("fresh quote failed; falling back to the recorded quote");
      }
      stats.fresh++;
      return toCheck(base, res, "fresh");
    } catch (freshError) {
      if (storedQuoted === null) {
        stats.offline++;
        return offlineCheck(base, r, errorMessage(freshError));
      }
      try {
        const res = await replayTransaction({
          client: opts.replayClient,
          chain: opts.chain,
          txHash: r.txHash as Hex,
          poolId: r.poolId as Hex,
          poolKey: key,
          toleranceBps: opts.toleranceBps,
          quotedOverride: storedQuoted,
          outputCurrencyOverride: storedOutput,
        });
        stats.recorded++;
        return toCheck(base, res, "recorded");
      } catch (e) {
        stats.offline++;
        return offlineCheck(base, r, errorMessage(e));
      }
    } finally {
      done++;
      if (done === 1 || done % 25 === 0) {
        console.error(`[wide] re-derive replay ${done}/${sourceResults.length}`);
      }
    }
  }

  async function worker(): Promise<void> {
    while (true) {
      const index = cursor++;
      if (index >= sourceResults.length) return;
      checks.push(await deriveOne(sourceResults[index]));
    }
  }
  await Promise.all(
    Array.from({ length: Math.max(1, opts.concurrency) }, () => worker()),
  );
  checks.sort(
    (a, b) =>
      a.hook.localeCompare(b.hook) ||
      a.block - b.block ||
      a.txHash.localeCompare(b.txHash),
  );

  // Rechecks: same transaction, fresh quote when possible, otherwise the
  // recorded quote, and require the same gap within tolerance.
  opts.pool.resetCooldowns();
  const rechecks = await recheckShortfalls(
    checks,
    opts.recheckCount,
    opts.toleranceBps,
    async (check) => {
      const key = keys.get(check.poolId);
      const runFresh = async (): Promise<any> => {
        const res = await replayTransaction({
          client: opts.replayClient,
          chain: opts.chain,
          txHash: check.txHash as Hex,
          poolId: check.poolId as Hex,
          poolKey: key,
          toleranceBps: opts.toleranceBps,
        });
        return Object.assign(res, { recheckQuoteSource: "fresh" });
      };
      try {
        return await runFresh();
      } catch (e) {
        if (check.quoted === null) throw e;
        const res = await replayTransaction({
          client: opts.replayClient,
          chain: opts.chain,
          txHash: check.txHash as Hex,
          poolId: check.poolId as Hex,
          poolKey: key,
          toleranceBps: opts.toleranceBps,
          quotedOverride: BigInt(check.quoted),
          outputCurrencyOverride: check.outputCurrency
            ? (check.outputCurrency as Address)
            : null,
        });
        return Object.assign(res, { recheckQuoteSource: "recorded" });
      }
    },
  );

  const swapChecks: SwapCheck[] = checks.map((c) => ({
    hook: c.hook,
    verdict: c.verdict,
    gapBps: c.gapBps,
    txHash: c.txHash,
    poolVerdict: c.poolVerdict,
    poolGapBps: c.poolGapBps,
    unconfirmed: c.unconfirmed ?? false,
    poolUnconfirmed: c.poolUnconfirmed ?? false,
  }));
  const { hooks: hookSummaries, totals, poolTotals } = summarizeHooks(
    swapChecks,
    hookList,
  );
  const swapDelta = swapDeltaSummary(hookSummaries);

  const flagCounts = { beforeSwapReturnsDelta: 0, afterSwapReturnsDelta: 0 };
  for (const hook of hookList) {
    const perms = hookPermissions(hook as Address);
    if (perms.beforeSwapReturnsDelta) flagCounts.beforeSwapReturnsDelta++;
    if (perms.afterSwapReturnsDelta) flagCounts.afterSwapReturnsDelta++;
  }

  const unknownReasons: Record<string, number> = {};
  const poolUnknownReasons: Record<string, number> = {};
  let firstInBlockChecked = 0;
  let nativeOutputChecked = 0;
  let hooksNoReplayableSwap = 0;
  for (const hook of hookSummaries) {
    if (hook.swapsChecked === 0) hooksNoReplayableSwap++;
  }
  for (const check of checks) {
    if (check.verdict === "unknown") {
      const reason = unknownReason(check);
      unknownReasons[reason] = (unknownReasons[reason] ?? 0) + 1;
    } else if (check.unconfirmed) {
      unknownReasons["unconfirmed-shortfall"] =
        (unknownReasons["unconfirmed-shortfall"] ?? 0) + 1;
    }
    if (check.poolVerdict === "unknown") {
      const reason = poolUnknownReason(check);
      poolUnknownReasons[reason] = (poolUnknownReasons[reason] ?? 0) + 1;
    } else if (check.poolUnconfirmed) {
      poolUnknownReasons["unconfirmed-shortfall"] =
        (poolUnknownReasons["unconfirmed-shortfall"] ?? 0) + 1;
    }
    if (check.firstInBlock) firstInBlockChecked++;
    if (check.outputCurrency?.toLowerCase() === NATIVE_CURRENCY) {
      nativeOutputChecked++;
    }
  }

  const s = source.scan ?? {};
  const payload = {
    lane: "forensics",
    label: "information, not proof",
    generatedAt: new Date().toISOString(),
    chain: opts.chain.name,
    chainId: opts.chain.chainId,
    /** Headline is the pool-level number; totals below is user level. */
    headline: poolHeadline(poolTotals),
    poolTotals,
    userHeadline: headline(totals),
    totals,
    blockRange: source.blockRange,
    scan: {
      swapChunkBlocks: s.swapChunkBlocks ?? null,
      perHook: s.perHook ?? null,
      recheckAttempts: opts.recheckCount,
      concurrency: opts.concurrency,
      initFrom: s.initFrom ?? null,
      initChunks: s.initChunks ?? null,
      swapsScanned: s.swapsScanned ?? null,
      poolsSeen: s.poolsSeen ?? null,
      poolsResolved: s.poolsResolved ?? null,
      poolsUnresolved: s.poolsUnresolved ?? null,
      // The original collection pass. This re-derivation did not re-resolve
      // the full pool set; see rerun.keyResolution below.
      keySources: s.keySources ?? null,
      hooksWithSwaps: hookList.length,
      hooksNoReplayableSwap,
      swapsReplayed: checks.length,
      firstInBlockReplays: firstInBlockChecked,
      nativeOutputReplays: nativeOutputChecked,
    },
    rerun: {
      sourceGeneratedAt: source.generatedAt ?? null,
      sourceResults: sourceResults.length,
      method:
        "re-replayed only the swaps already sampled in the source JSON; no Swap-log block scan",
      sourceScanNote:
        "blockRange and scan describe the original collection pass; scan.keySources is that pass's key resolution, not this re-derivation",
      sampledPools: firstTxByPool.size,
      keyResolution: {
        fromCalldata: keysFromCalldata,
        fromPositionManager: keysFromPositionManager,
        unresolved: keysUnresolved,
      },
      quotes: {
        fresh: stats.fresh,
        recorded: stats.recorded,
        offlineFallback: stats.offline,
      },
      toleranceBps: opts.toleranceBps,
    },
    hookFlagCounts: { ...flagCounts, hooksWithSwapDelta: swapDelta.hooks },
    swapDeltaHooks: swapDelta,
    unknownReasons,
    poolUnknownReasons,
    hooks: hookSummaries,
    rechecks,
    results: checks,
    rpc: opts.pool.stats(),
    caveats: CAVEATS,
  };

  await mkdir(dirname(opts.outPath), { recursive: true });
  await writeFile(opts.outPath, JSON.stringify(payload, null, 2));
  console.error(`[wide] wrote ${opts.outPath}`);
  console.log(`\n[wide] ${payload.headline}`);
  console.log(`[wide] user level: ${payload.userHeadline}`);
}

async function main(): Promise<void> {
  const { parseArgs } = await import("node:util");
  const { values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      chain: { type: "string" },
      blocks: { type: "string" },
      chunk: { type: "string" },
      "per-hook": { type: "string" },
      pace: { type: "string" },
      out: { type: "string" },
      cache: { type: "string" },
      "from-block": { type: "string" },
      "to-block": { type: "string" },
      "init-from": { type: "string" },
      "max-calldata": { type: "string" },
      "calldata-attempts": { type: "string" },
      "init-lookback-chunks": { type: "string" },
      "history-workers": { type: "string" },
      "history-retry": { type: "boolean" },
      "no-history-scan": { type: "boolean" },
      concurrency: { type: "string" },
      recheck: { type: "string" },
      "rescan-json": { type: "string" },
      "tolerance-bps": { type: "string" },
      rpc: { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    console.log(
      "usage: bun src/scan-wide.ts --chain base --blocks 50000 [--per-hook 5] [--chunk 10000] [--pace 120] [--concurrency 3] [--out out/base-scan-wide.json] [--cache /tmp/wide-cache.json] [--from-block N --to-block N] [--init-from N] [--max-calldata 500] [--calldata-attempts 2] [--history-workers 4] [--no-history-scan] [--recheck 2] [--rpc URL ...]\n       bun src/scan-wide.ts --rescan-json out/base-scan-wide.json [--out out/base-scan-wide.json] [--recheck 2] [--concurrency 4] [--tolerance-bps 0.1]",
    );
    return;
  }

  const chainName = values.chain ?? "base";
  if (!isChainName(chainName)) {
    throw new Error(`unknown chain "${chainName}" (use base or sepolia)`);
  }
  const chain: ChainConfig = CHAINS[chainName];
  const blockCount = intOption(values.blocks, 50_000, "--blocks");
  if (blockCount <= 0) throw new Error("--blocks must be positive");
  const chunkBlocks = BigInt(intOption(values.chunk, 10_000, "--chunk"));
  if (chunkBlocks <= 0n) throw new Error("--chunk must be positive");
  const perHook = intOption(values["per-hook"], 5, "--per-hook");
  if (perHook <= 0) throw new Error("--per-hook must be positive");
  const recheckCount = intOption(values.recheck, 2, "--recheck");
  const paceMs = intOption(values.pace, 120, "--pace");
  const toleranceBps = values["tolerance-bps"]
    ? Number(values["tolerance-bps"])
    : DEFAULT_TOLERANCE_BPS;
  if (!Number.isFinite(toleranceBps) || toleranceBps < 0) {
    throw new Error(`invalid --tolerance-bps: ${values["tolerance-bps"]}`);
  }

  const pool = new RpcPool(chain, values.rpc ?? [], { paceMs });

  if (values["rescan-json"]) {
    await rescanFromJson({
      sourcePath: values["rescan-json"],
      outPath: values.out ?? `out/${chainName}-scan-wide.json`,
      chain,
      pool,
      replayClient: pool.asReplayClient(),
      recheckCount,
      concurrency: intOption(values.concurrency, 3, "--concurrency"),
      toleranceBps,
    });
    return;
  }

  const latest = BigInt(await pool.request("eth_blockNumber", []));
  const toBlock = values["to-block"]
    ? BigInt(values["to-block"])
    : latest;
  const fromBlock = values["from-block"]
    ? BigInt(values["from-block"])
    : toBlock - BigInt(blockCount) + 1n;
  if (fromBlock < 0n) throw new Error("--from-block is negative");
  if (toBlock < fromBlock) throw new Error("--to-block is before --from-block");

  const initFrom = BigInt(
    values["init-from"] ?? chain.v4DeployBlock ?? 0,
  );

  console.error(
    `[wide] chain ${chainName} blocks ${fromBlock}..${toBlock} (${Number(toBlock - fromBlock + 1n)})`,
  );

  // --- Swaps --------------------------------------------------------------
  let swaps: WideSwap[] = [];
  let rawLogCount = 0;
  let cachedKeys: Record<string, PoolKey> | null = null;
  let usedCache = false;
  const cachePath = values.cache;
  if (cachePath && existsSync(cachePath)) {
    try {
      const cached = JSON.parse(readFileSync(cachePath, "utf8"));
      if (
        cached.chain === chainName &&
        BigInt(cached.fromBlock) === fromBlock &&
        BigInt(cached.toBlock) === toBlock
      ) {
        swaps = (cached.swaps ?? []).map((s: any) => ({
          ...s,
          amount0: BigInt(s.amount0),
          amount1: BigInt(s.amount1),
        }));
        cachedKeys = cached.keys ?? {};
        usedCache = true;
        console.error(
          `[wide] using cached swaps (${swaps.length}) and ${Object.keys(cachedKeys ?? {}).length} keys from ${cachePath}`,
        );
      }
    } catch {
      // corrupt cache: refetch
    }
  }
  if (!usedCache) {
    console.error("[wide] fetching Swap logs...");
    const swapLogs = await pool.getLogsRange(
      chain.poolManager,
      [SWAP_TOPIC],
      fromBlock,
      toBlock,
      { chunkBlocks },
    );
    rawLogCount = swapLogs.length;
    for (const log of swapLogs) {
      const args = decodeSwapLog(log as RawLog);
      if (!args) continue;
      swaps.push({
        tx: String(log.transactionHash),
        block: Number(log.blockNumber),
        index: Number(log.logIndex),
        id: args.id.toLowerCase(),
        amount0: args.amount0,
        amount1: args.amount1,
        sender: args.sender,
      });
    }
  }

  const saveCache = async (
    resolvedKeys: Map<string, PoolKey>,
  ): Promise<void> => {
    if (!cachePath) return;
    await mkdir(dirname(cachePath), { recursive: true });
    await writeFile(
      cachePath,
      JSON.stringify({
        chain: chainName,
        fromBlock: Number(fromBlock),
        toBlock: Number(toBlock),
        swaps: swaps.map((s) => ({
          ...s,
          amount0: s.amount0.toString(),
          amount1: s.amount1.toString(),
        })),
        keys: Object.fromEntries(resolvedKeys),
      }),
    );
  };
  const pools = new Map<string, WideSwap[]>();
  for (const swap of swaps) {
    const arr = pools.get(swap.id);
    if (arr) arr.push(swap);
    else pools.set(swap.id, [swap]);
  }
  console.error(
    `[wide] ${swaps.length} swaps in ${pools.size} pools (${rawLogCount} raw logs)`,
  );

  // --- PoolKeys ------------------------------------------------------------
  // Three cheap sources, most-established first:
  //   1. PositionManager.poolKeys (one Multicall3 batch per 100 pools)
  //   2. the swap transaction's calldata (router-agnostic keccak match)
  //   3. PoolManager.Initialize in a short lookback from the first swap
  // Every v4 pool emits Initialize, but publicnode's archive log index only
  // reaches back so far; a full historical scan (Base v4 deploy ~25.35M) is
  // opt-in via --deep-history because it is hundreds of 50k-block requests.
  const keys = new Map<string, PoolKey>();
  const keySources = new Map<string, string>();
  const unresolved = new Set(pools.keys());
  let cacheRestored = 0;
  if (cachedKeys) {
    for (const [id, key] of Object.entries(cachedKeys)) {
      if (!unresolved.has(id)) continue;
      if (computePoolId(key).toLowerCase() !== id) continue;
      keys.set(id, key);
      keySources.set(id, "cache");
      unresolved.delete(id);
      cacheRestored++;
    }
    console.error(
      `[wide] cache restored ${keys.size} keys, unresolved ${unresolved.size}`,
    );
  }
  const replayClient = pool.asReplayClient();
  let posmResolved = 0;
  let calldataResolved = 0;
  let initResolved = 0;
  let initChunks = 0;

  // 0) Initialize events inside the swap window (cheap, covers new pools)
  console.error("[wide] resolving PoolKeys from Initialize events in range...");
  try {
    const initLogs = await pool.getLogsRange(
      chain.poolManager,
      [INITIALIZE_TOPIC],
      fromBlock,
      toBlock,
      { chunkBlocks: 10_000n },
    );
    for (const log of initLogs) {
      const event = decodeInitializeLog(log as RawLog);
      if (!event) continue;
      const id = event.id.toLowerCase();
      if (!unresolved.has(id)) continue;
      const key: PoolKey = {
        currency0: event.currency0,
        currency1: event.currency1,
        fee: event.fee,
        tickSpacing: event.tickSpacing,
        hooks: event.hooks,
      };
      if (computePoolId(key).toLowerCase() !== id) continue;
      keys.set(id, key);
      keySources.set(id, "PoolManager.Initialize (in range)");
      unresolved.delete(id);
      initResolved++;
    }
  } catch (e) {
    console.error(
      `[wide] in-range Initialize fetch failed: ${errorMessage(e)}`,
    );
  }
  console.error(
    `[wide] in-range Initialize resolved ${initResolved}, unresolved ${unresolved.size}`,
  );

  // 1) PositionManager.poolKeys
  console.error(
    `[wide] resolving ${unresolved.size} PoolKeys via PositionManager...`,
  );
  const posmTargets = [...unresolved];
  for (let i = 0; i < posmTargets.length; i += 100) {
    const ids = posmTargets.slice(i, i + 100);
    let results: any[] = [];
    try {
      results = await pool.multicall({
        multicallAddress: MULTICALL3,
        allowFailure: true,
        contracts: ids.map((id) => ({
          address: chain.positionManager,
          abi: positionManagerAbi,
          functionName: "poolKeys",
          args: [id.slice(0, 52) as Hex],
        })),
      });
    } catch (e) {
      console.error(
        `[wide] PositionManager batch ${Math.floor(i / 100)} failed: ${errorMessage(e)}`,
      );
      continue;
    }
    results.forEach((res, j) => {
      if (res?.status !== "success") return;
      const arr = res.result as readonly [
        Address,
        Address,
        number,
        number,
        Address,
      ];
      if (!arr || Number(arr[3]) === 0) return;
      const key: PoolKey = {
        currency0: arr[0],
        currency1: arr[1],
        fee: Number(arr[2]),
        tickSpacing: Number(arr[3]),
        hooks: arr[4],
      };
      if (computePoolId(key).toLowerCase() !== ids[j]) return;
      keys.set(ids[j], key);
      keySources.set(ids[j], "PositionManager.poolKeys");
      unresolved.delete(ids[j]);
      posmResolved++;
    });
    if (Math.floor(i / 100) % 5 === 0 || unresolved.size === 0) {
      console.error(
        `[wide] PositionManager ${Math.min(i + 100, posmTargets.length)}/${posmTargets.length}, resolved ${keys.size}, unresolved ${unresolved.size}`,
      );
    }
  }

  // 2) Swap transaction calldata
  const maxCalldata = intOption(values["max-calldata"], 500, "--max-calldata");
  const calldataTargets = [...unresolved]
    .sort((a, b) => pools.get(b)!.length - pools.get(a)!.length)
    .slice(0, maxCalldata);
  if (calldataTargets.length > 0) {
    console.error(
      `[wide] trying calldata for ${calldataTargets.length} unresolved pools...`,
    );
  }
  const extraRpcUrls = values.rpc ?? [];
  const calldataAttempts = intOption(
    values["calldata-attempts"],
    2,
    "--calldata-attempts",
  );
  for (let i = 0; i < calldataTargets.length; i += 50) {
    const slice = calldataTargets.slice(i, i + 50);
    for (let attempt = 0; attempt < calldataAttempts; attempt++) {
      const still = slice.filter((id) => unresolved.has(id));
      if (still.length === 0) break;
      const hashById = new Map<string, string>();
      for (const id of still) {
        const distinct = [...new Set(pools.get(id)!.map((s) => s.tx))];
        const hash = distinct[attempt];
        if (hash) hashById.set(id, hash);
      }
      if (hashById.size === 0) break;
      const txs = await fetchTransactionsBatch(
        chain,
        [...new Set(hashById.values())],
        extraRpcUrls,
      );
      for (const [id, txHash] of hashById) {
        const tx = txs.get(txHash.toLowerCase());
        if (!tx) continue;
        const key = findPoolKeyInCalldata(tx.input, id as Hex);
        if (key && computePoolId(key).toLowerCase() === id) {
          keys.set(id, key);
          keySources.set(id, "tx calldata");
          unresolved.delete(id);
          calldataResolved++;
        }
      }
    }
    console.error(
      `[wide] calldata ${Math.min(i + 50, calldataTargets.length)}/${calldataTargets.length}, resolved ${calldataResolved}, unresolved ${unresolved.size}`,
    );
  }

  // 3) Initialize lookback from the pool's first swap block
  const lookbackChunks = intOption(
    values["init-lookback-chunks"],
    0,
    "--init-lookback-chunks",
  );
  const initTargets = [...unresolved];
  if (initTargets.length > 0) {
    console.error(
      `[wide] Initialize lookback (${lookbackChunks} x 50k blocks) for ${initTargets.length} pools...`,
    );
  }
  for (const id of initTargets) {
    const first = pools.get(id)![0];
    let end = BigInt(first.block);
    for (let k = 0; k < lookbackChunks && unresolved.has(id); k++) {
      const start = end - 49_999n > initFrom ? end - 49_999n : initFrom;
      try {
        const logs = await pool.getLogsRange(
          chain.poolManager,
          [INITIALIZE_TOPIC, id],
          start,
          end,
          { chunkBlocks: 50_000n },
        );
        for (const log of logs) {
          const event = decodeInitializeLog(log as RawLog);
          if (!event || event.id.toLowerCase() !== id) continue;
          const key: PoolKey = {
            currency0: event.currency0,
            currency1: event.currency1,
            fee: event.fee,
            tickSpacing: event.tickSpacing,
            hooks: event.hooks,
          };
          if (computePoolId(key).toLowerCase() !== id) continue;
          keys.set(id, key);
          keySources.set(id, "PoolManager.Initialize lookback");
          unresolved.delete(id);
          initResolved++;
          break;
        }
      } catch {
        // keep going; another source may resolve the pool
      }
      initChunks++;
      if (end <= initFrom) break;
      end = start - 1n;
    }
  }

  // 4) Full Initialize history, newest first, bounded concurrency.
  await saveCache(keys);
  if (!values["no-history-scan"] && unresolved.size > 0) {
    const historyWorkers = intOption(
      values["history-workers"],
      4,
      "--history-workers",
    );
    initResolved += await resolveFromInitializeHistory(
      pool,
      chain,
      toBlock,
      initFrom,
      unresolved,
      keys,
      keySources,
      historyWorkers,
      Boolean(values["history-retry"]),
    );
  }
  await saveCache(keys);

  console.error(
    `[wide] keys: ${keys.size}/${pools.size} (PositionManager ${posmResolved}, calldata ${calldataResolved}, Initialize ${initResolved}), unresolved ${unresolved.size}`,
  );

  // --- Hook candidates and sampling --------------------------------------
  const byHook = buildCandidates(pools, keys, swaps);
  const hookList = [...byHook.keys()];
  const selected: Array<{ hook: string; candidate: HookCandidate }> = [];
  for (const hook of hookList) {
    for (const candidate of pickHookSamples(byHook.get(hook)!, perHook)) {
      selected.push({ hook, candidate });
    }
  }
  const flagCounts = { beforeSwapReturnsDelta: 0, afterSwapReturnsDelta: 0 };
  for (const hook of hookList) {
    const perms = hookPermissions(hook as Address);
    if (perms.beforeSwapReturnsDelta) flagCounts.beforeSwapReturnsDelta++;
    if (perms.afterSwapReturnsDelta) flagCounts.afterSwapReturnsDelta++;
  }
  console.error(
    `[wide] ${hookList.length} non-zero hooks with replayable swaps; replaying ${selected.length} swaps (up to ${perHook}/hook)`,
  );

  // --- Replays ------------------------------------------------------------
  // The archive-limited Initialize scan can leave endpoints in a long
  // cooldown; receipts and quotes at recent blocks are still available.
  pool.resetCooldowns();
  const checks: CheckResult[] = [];
  const rechecks: any[] = [];
  const concurrency = intOption(values.concurrency, 3, "--concurrency");
  let cursor = 0;
  let done = 0;

  async function replayOne(index: number): Promise<void> {
    const { hook, candidate } = selected[index];
    const { swap } = candidate;
    try {
      const result = await Promise.race([
        replayTransaction({
          client: replayClient,
          chain,
          txHash: swap.tx as Hex,
          poolId: swap.id as Hex,
          poolKey: candidate.key,
          toleranceBps,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("replay timed out after 45s")), 45_000),
        ),
      ]);
      checks.push({
        hook,
        poolId: swap.id,
        txHash: swap.tx,
        block: swap.block,
        verdict: result.verdict,
        quoted: result.quoted,
        settled: result.settled,
        eventOut: result.eventOut,
        gapVsQuote: result.gapVsQuote,
        gapBps: result.gapBps,
        reason: result.reason,
        poolPaid: result.poolPaid,
        poolGrossPaid: result.poolGrossPaid,
        poolExcludedTo: result.poolExcludedTo,
        poolGapVsQuote: result.poolGapVsQuote,
        poolGapBps: result.poolGapBps,
        poolVerdict: result.poolVerdict,
        poolReason: result.poolReason,
        poolTransferCount: result.poolTransferCount,
        poolPayouts: result.poolPayouts,
        nativeUnwrapped: result.nativeUnwrapped,
        outputCurrency: result.outputCurrency,
        poolStateUnchanged: result.poolStateUnchanged,
        firstInBlock: candidate.firstInBlock,
        poolKeySource: keySources.get(swap.id) ?? result.poolKeySource,
        quoteError: result.quoteError,
        quoteReverted: result.quoteReverted,
        stateCheckError: result.stateCheckError,
        settledRecipient: result.settledRecipient,
        settledTransferCount: result.settledTransferCount,
        notes: result.notes,
      });
    } catch (e) {
      checks.push({
        hook,
        poolId: swap.id,
        txHash: swap.tx,
        block: swap.block,
        verdict: "unknown",
        quoted: null,
        settled: null,
        eventOut: null,
        gapVsQuote: null,
        gapBps: null,
        reason: null,
        poolPaid: null,
        poolGrossPaid: null,
        poolExcludedTo: null,
        poolGapVsQuote: null,
        poolGapBps: null,
        poolVerdict: "unknown",
        poolReason: null,
        poolTransferCount: null,
        poolPayouts: null,
        nativeUnwrapped: null,
        outputCurrency: null,
        poolStateUnchanged: null,
        firstInBlock: candidate.firstInBlock,
        poolKeySource: null,
        quoteError: null,
        quoteReverted: false,
        stateCheckError: null,
        settledRecipient: null,
        settledTransferCount: null,
        notes: [],
        error: errorMessage(e),
      });
    } finally {
      done++;
      if (done === 1 || done % 10 === 0) {
        console.error(
          `[wide] replay ${done}/${selected.length} (hook ${hook.slice(0, 10)})`,
        );
      }
    }
  }

  async function worker(): Promise<void> {
    while (true) {
      const index = cursor++;
      if (index >= selected.length) return;
      await replayOne(index);
    }
  }

  await Promise.all(
    Array.from({ length: Math.max(1, concurrency) }, () => worker()),
  );
  checks.sort(
    (a, b) =>
      a.hook.localeCompare(b.hook) ||
      a.block - b.block ||
      a.txHash.localeCompare(b.txHash),
  );

  // --- Shortfall re-checks ------------------------------------------------
  pool.resetCooldowns();
  rechecks.push(
    ...(await recheckShortfalls(
      checks,
      recheckCount,
      toleranceBps,
      (check) =>
        replayTransaction({
          client: replayClient,
          chain,
          txHash: check.txHash as Hex,
          poolId: check.poolId as Hex,
          poolKey: keys.get(check.poolId) ?? undefined,
          toleranceBps,
        }),
    )),
  );

  // --- Summary ------------------------------------------------------------
  const swapChecks: SwapCheck[] = checks.map((c) => ({
    hook: c.hook,
    verdict: c.verdict,
    gapBps: c.gapBps,
    txHash: c.txHash,
    poolVerdict: c.poolVerdict,
    poolGapBps: c.poolGapBps,
    unconfirmed: c.unconfirmed ?? false,
    poolUnconfirmed: c.poolUnconfirmed ?? false,
  }));
  const { hooks: hookSummaries, totals, poolTotals } = summarizeHooks(
    swapChecks,
    hookList,
  );
  const swapDelta = swapDeltaSummary(hookSummaries);

  const unknownReasons: Record<string, number> = {};
  const poolUnknownReasons: Record<string, number> = {};
  let firstInBlockChecked = 0;
  let nativeOutputChecked = 0;
  let hooksNoReplayableSwap = 0;
  for (const hook of hookSummaries) {
    if (hook.swapsChecked === 0) hooksNoReplayableSwap++;
  }
  for (const check of checks) {
    if (check.verdict === "unknown") {
      const reason = unknownReason(check);
      unknownReasons[reason] = (unknownReasons[reason] ?? 0) + 1;
    } else if (check.unconfirmed) {
      unknownReasons["unconfirmed-shortfall"] =
        (unknownReasons["unconfirmed-shortfall"] ?? 0) + 1;
    }
    if (check.poolVerdict === "unknown") {
      const reason = poolUnknownReason(check);
      poolUnknownReasons[reason] = (poolUnknownReasons[reason] ?? 0) + 1;
    } else if (check.poolUnconfirmed) {
      poolUnknownReasons["unconfirmed-shortfall"] =
        (poolUnknownReasons["unconfirmed-shortfall"] ?? 0) + 1;
    }
    if (check.firstInBlock) firstInBlockChecked++;
    if (check.outputCurrency?.toLowerCase() === NATIVE_CURRENCY) {
      nativeOutputChecked++;
    }
  }

  const payload = {
    lane: "forensics",
    label: "information, not proof",
    generatedAt: new Date().toISOString(),
    chain: chainName,
    chainId: chain.chainId,
    /** Headline is the pool-level number; totals below is user level. */
    headline: poolHeadline(poolTotals),
    poolTotals,
    userHeadline: headline(totals),
    totals,
    blockRange: {
      from: Number(fromBlock),
      to: Number(toBlock),
      blocks: Number(toBlock - fromBlock + 1n),
    },
    scan: {
      swapChunkBlocks: Number(chunkBlocks),
      perHook,
      recheckAttempts: recheckCount,
      concurrency,
      initFrom: Number(initFrom),
      initChunks,
      swapsScanned: swaps.length,
      poolsSeen: pools.size,
      poolsResolved: keys.size,
      poolsUnresolved: unresolved.size,
      keySources: {
        cacheRestored,
        positionManager: posmResolved,
        txCalldata: calldataResolved,
        initialize: initResolved,
      },
      hooksWithSwaps: hookList.length,
      hooksNoReplayableSwap,
      swapsReplayed: checks.length,
      firstInBlockReplays: firstInBlockChecked,
      nativeOutputReplays: nativeOutputChecked,
    },
    hookFlagCounts: { ...flagCounts, hooksWithSwapDelta: swapDelta.hooks },
    swapDeltaHooks: swapDelta,
    unknownReasons,
    poolUnknownReasons,
    hooks: hookSummaries,
    rechecks,
    results: checks,
    rpc: pool.stats(),
    caveats: CAVEATS,
  };

  const outPath = values.out ?? `out/${chainName}-scan-wide.json`;
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(payload, null, 2));
  console.error(`[wide] wrote ${outPath}`);

  const { results: _results, hooks: _hooks, ...head } = payload;
  console.log(JSON.stringify(head, null, 2));
  console.log(`\n[wide] ${payload.headline}`);
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(`[wide] failed: ${errorMessage(e)}`);
    process.exitCode = 1;
  });
}
