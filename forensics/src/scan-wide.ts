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
  "Settlement is read from ERC20 Transfer logs. Multi-hop routes, split routes, aggregator fees, refunds, hook-paid bonuses and ERC-6909 claim-based takes can distort it; suspicious over-counts are labelled unknown instead of shortfall.",
  "Native-ETH output has no ETH Transfer log. A WETH unwrap (Transfer to 0x0) in the receipt is reported as information only because the ETH recipient is not observable.",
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
  nativeUnwrapped: string | null;
  outputCurrency: string | null;
  poolStateUnchanged: boolean | null;
  firstInBlock: boolean;
  poolKeySource: string | null;
  quoteError: string | null;
  stateCheckError: string | null;
  settledRecipient: string | null;
  settledTransferCount: number | null;
  notes: string[];
  error?: string;
  /** A shortfall that did not reproduce on both re-checks. */
  unconfirmed?: boolean;
}

function unknownReason(r: CheckResult): string {
  if (r.error) return "replay-failed";
  if (r.quoteError) return "quote-failed";
  if (r.outputCurrency?.toLowerCase() === NATIVE_CURRENCY)
    return "native-eth-output";
  if (r.poolStateUnchanged === false)
    return "earlier-pool-event-in-block";
  if (r.settled === null) return "settlement-not-attributable";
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
      rpc: { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    console.log(
      "usage: bun src/scan-wide.ts --chain base --blocks 50000 [--per-hook 5] [--chunk 10000] [--pace 120] [--concurrency 3] [--out out/base-scan-wide.json] [--cache /tmp/wide-cache.json] [--from-block N --to-block N] [--init-from N] [--max-calldata 500] [--calldata-attempts 2] [--history-workers 4] [--no-history-scan] [--recheck 2] [--rpc URL ...]",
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

  const pool = new RpcPool(chain, values.rpc ?? [], { paceMs });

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
  if (cachedKeys) {
    for (const [id, key] of Object.entries(cachedKeys)) {
      if (!unresolved.has(id)) continue;
      if (computePoolId(key).toLowerCase() !== id) continue;
      keys.set(id, key);
      keySources.set(id, "cache");
      unresolved.delete(id);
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
        nativeUnwrapped: result.nativeUnwrapped,
        outputCurrency: result.outputCurrency,
        poolStateUnchanged: result.poolStateUnchanged,
        firstInBlock: candidate.firstInBlock,
        poolKeySource: keySources.get(swap.id) ?? result.poolKeySource,
        quoteError: result.quoteError,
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
        nativeUnwrapped: null,
        outputCurrency: null,
        poolStateUnchanged: null,
        firstInBlock: candidate.firstInBlock,
        poolKeySource: null,
        quoteError: null,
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
  for (const check of checks) {
    if (check.verdict !== "shortfall") continue;
    const record: any = {
      hook: check.hook,
      poolId: check.poolId,
      txHash: check.txHash,
      block: check.block,
      firstResult: {
        verdict: check.verdict,
        gapVsQuote: check.gapVsQuote,
        gapBps: check.gapBps,
      },
      attempts: [],
      confirmed: true,
    };
    for (let k = 0; k < recheckCount; k++) {
      try {
        const result = await replayTransaction({
          client: replayClient,
          chain,
          txHash: check.txHash as Hex,
          poolId: check.poolId as Hex,
          poolKey: keys.get(check.poolId) ?? undefined,
        });
        record.attempts.push({
          verdict: result.verdict,
          gapVsQuote: result.gapVsQuote,
          gapBps: result.gapBps,
          quoteError: result.quoteError,
          poolStateUnchanged: result.poolStateUnchanged,
        });
        if (result.verdict !== "shortfall") record.confirmed = false;
      } catch (e) {
        record.attempts.push({ verdict: "unknown", error: errorMessage(e) });
        record.confirmed = false;
      }
    }
    if (!record.confirmed) check.unconfirmed = true;
    rechecks.push(record);
  }

  // --- Summary ------------------------------------------------------------
  const swapChecks: SwapCheck[] = checks.map((c) => ({
    hook: c.hook,
    verdict: c.verdict,
    gapBps: c.gapBps,
    txHash: c.txHash,
    unconfirmed: c.unconfirmed ?? false,
  }));
  const { hooks: hookSummaries, totals } = summarizeHooks(
    swapChecks,
    hookList,
  );

  const unknownReasons: Record<string, number> = {};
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
    }
    if (check.unconfirmed) {
      unknownReasons["unconfirmed-shortfall"] =
        (unknownReasons["unconfirmed-shortfall"] ?? 0) + 1;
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
    headline: headline(totals),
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
    hookFlagCounts: flagCounts,
    unknownReasons,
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
