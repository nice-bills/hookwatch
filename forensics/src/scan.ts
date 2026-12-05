#!/usr/bin/env bun
/**
 * Scan recent Uniswap v4 swaps on a chain, keep pools whose hook advertises
 * BEFORE_SWAP_RETURNS_DELTA or AFTER_SWAP_RETURNS_DELTA, replay a sample of
 * them from the public record and write a JSON summary.
 *
 *   bun src/scan.ts --chain base --blocks 2000 [--max 12] [--rpc <url>]
 *
 * Only public RPCs, one request at a time, small delays between replays.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Address, Hex } from "viem";
import { positionManagerAbi } from "./abi";
import { CHAINS, isChainName, type ChainConfig } from "./chains";
import { createClient, errorMessage, rpcHost, sleep } from "./client";
import {
  decodeInitializeLog,
  decodeSwapLog,
  findPoolKeyInCalldata,
  hookPermissions,
  INITIALIZE_TOPIC,
  SWAP_TOPIC,
  type InitializeEventArgs,
  type PoolKey,
  type RawLog,
  type SwapEventArgs,
} from "./decode";
import { replayTransaction, type ReplayResult } from "./replay";

const MULTICALL3 =
  "0xcA11bde05977b3631167028862bE2a173976CA11" as Address;

interface SwapEntry {
  log: RawLog;
  args: SwapEventArgs;
}

interface PoolStat {
  id: Hex;
  swaps: number;
  /** Most recent swap for this pool (used only as a fallback). */
  last: SwapEntry;
  /** Most recent swap that is the first swap for this pool in its block. */
  firstInBlock: SwapEntry;
}

interface ScanError {
  txHash: string | null;
  poolId: string;
  hook: string | null;
  verdict: "unknown";
  error: string;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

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

async function main(): Promise<void> {
  const { parseArgs } = await import("node:util");
  const { values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      chain: { type: "string" },
      blocks: { type: "string" },
      rpc: { type: "string" },
      max: { type: "string" },
      "max-calldata": { type: "string" },
      pace: { type: "string" },
      out: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    console.log(
      "usage: bun src/scan.ts --chain base --blocks 2000 [--max 12] [--rpc <url>] [--out out/base-scan.json]",
    );
    return;
  }

  const chainName = values.chain ?? "base";
  if (!isChainName(chainName)) {
    throw new Error(`unknown chain "${chainName}" (use base or sepolia)`);
  }
  const chain: ChainConfig = CHAINS[chainName];
  const blockCount = intOption(values.blocks, 2000, "--blocks");
  if (blockCount <= 0) throw new Error("--blocks must be positive");
  const sampleSize = intOption(values.max, 12, "--max");
  const maxCalldataPools = intOption(
    values["max-calldata"],
    150,
    "--max-calldata",
  );
  const paceMs = intOption(values.pace, 120, "--pace");

  if (values.rpc) {
    const host = new URL(values.rpc).host;
    console.error(`[scan] using public RPC ${host}`);
  }
  const { client, rpcUrl } = await createClient(chain, values.rpc);
  const notes: string[] = [];

  console.error("[scan] latest block...");
  const latest = await client.getBlockNumber();
  const from =
    latest - BigInt(blockCount) + 1n > 0n
      ? latest - BigInt(blockCount) + 1n
      : 0n;
  console.error(`[scan] blocks ${from}..${latest} (${blockCount})`);

  console.error("[scan] fetching Swap logs...");
  const swapLogs = await client.getLogs({
    address: chain.poolManager,
    fromBlock: from,
    toBlock: latest,
    topics: [SWAP_TOPIC],
  });

  const pools = new Map<string, PoolStat>();
  let swapCount = 0;
  for (const log of swapLogs) {
    const args = decodeSwapLog(log as RawLog);
    if (!args) continue;
    swapCount++;
    const key = args.id.toLowerCase();
    const existing = pools.get(key);
    if (!existing) {
      const entry = { log: log as RawLog, args };
      pools.set(key, {
        id: args.id,
        swaps: 1,
        last: entry,
        firstInBlock: entry,
      });
    } else {
      existing.swaps++;
      const prevBlock = existing.last.log.blockNumber ?? 0n;
      const nextBlock = (log as RawLog).blockNumber ?? 0n;
      const prevIndex = existing.last.log.logIndex ?? -1;
      const nextIndex = (log as RawLog).logIndex ?? -1;
      // getLogs returns logs in chain order, so a new block means this is the
      // first swap this pool sees in that block. That swap's pre-state is
      // exactly block-1, which is what the replay quote uses.
      if (nextBlock !== prevBlock) {
        existing.firstInBlock = { log: log as RawLog, args };
      }
      if (
        nextBlock > prevBlock ||
        (nextBlock === prevBlock && nextIndex > prevIndex)
      ) {
        existing.last = { log: log as RawLog, args };
      }
    }
  }
  console.error(`[scan] ${swapCount} swaps, ${pools.size} unique pools`);

  // --- PoolKeys: Initialize logs in the scanned range ---------------------
  // The public RPC ignores extra topic filters (verified: topic1=poolId still
  // returns every Initialize log in the range), so fetch by topic0 only in
  // 5k-block chunks and filter client-side to the pools seen in this scan.
  const initEvents: InitializeEventArgs[] = [];
  const initChunks: Array<[bigint, bigint]> = [];
  for (let start = from; start <= latest; start += 5_000n) {
    const end = start + 4_999n > latest ? latest : start + 4_999n;
    initChunks.push([start, end]);
  }
  let initRequests = 0;
  if (pools.size > 0) {
    console.error(
      `[scan] fetching Initialize logs in ${initChunks.length} chunk(s)...`,
    );
    for (const [chunkFrom, chunkTo] of initChunks) {
      try {
        await sleep(paceMs);
        const initLogs = await client.getLogs({
          address: chain.poolManager,
          fromBlock: chunkFrom,
          toBlock: chunkTo,
          topics: [INITIALIZE_TOPIC],
        });
        initRequests++;
        for (const log of initLogs) {
          const decoded = decodeInitializeLog(log as RawLog);
          if (decoded && pools.has(decoded.id.toLowerCase())) {
            initEvents.push(decoded);
          }
        }
      } catch (e) {
        notes.push(
          `Initialize chunk ${chunkFrom}..${chunkTo} failed (${errorMessage(e)}); relying on PositionManager/calldata`,
        );
        console.error(
          `[scan] Initialize chunk ${chunkFrom}..${chunkTo} failed: ${errorMessage(e)}`,
        );
        break;
      }
    }
    console.error(
      `[scan] ${initEvents.length} matching Initialize events in ${initRequests} request(s)`,
    );
    notes.push(
      `PoolKeys from ${initEvents.length} PoolManager.Initialize events in blocks ${from}..${latest} (${initRequests} eth_getLogs request(s), client-side id filter)`,
    );
  }

  const keys = new Map<string, PoolKey>();
  const keySources = new Map<string, string>();
  for (const event of initEvents) {
    const k = event.id.toLowerCase();
    if (keys.has(k)) continue;
    keys.set(k, {
      currency0: event.currency0,
      currency1: event.currency1,
      fee: event.fee,
      tickSpacing: event.tickSpacing,
      hooks: event.hooks,
    });
    keySources.set(k, "Initialize");
  }

  // --- PoolKeys: PositionManager.poolKeys (multicall) ---------------------
  let unresolved = [...pools.keys()].filter((id) => !keys.has(id));
  if (unresolved.length > 0) {
    console.error(
      `[scan] resolving ${unresolved.length} old PoolKeys via PositionManager...`,
    );
    let posmResolved = 0;
    for (const ids of chunk(unresolved, 100)) {
      let results: any[] = [];
      try {
        await sleep(paceMs);
        results = (await client.multicall({
          multicallAddress: MULTICALL3,
          allowFailure: true,
          contracts: ids.map((id) => ({
            address: chain.positionManager,
            abi: positionManagerAbi,
            functionName: "poolKeys",
            args: [id.slice(0, 52) as Hex],
          })),
        })) as any[];
      } catch (e) {
        notes.push(
          `multicall poolKeys chunk failed (${errorMessage(e)}); falling back to calldata`,
        );
        continue;
      }
      results.forEach((res, i) => {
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
        keys.set(ids[i].toLowerCase(), key);
        keySources.set(ids[i].toLowerCase(), "PositionManager.poolKeys");
        posmResolved++;
      });
    }
    unresolved = [...pools.keys()].filter((id) => !keys.has(id));
    if (posmResolved > 0) {
      notes.push(
        `${posmResolved} old PoolKeys from PositionManager.poolKeys (multicall)`,
      );
    }
    console.error(
      `[scan] PositionManager resolved ${posmResolved}; ${unresolved.length} still unknown`,
    );
  }

  // --- PoolKeys: scan the swap transaction calldata -----------------------
  let calldataResolved = 0;
  const calldataTargets = unresolved.slice(0, maxCalldataPools);
  for (let i = 0; i < calldataTargets.length; i++) {
    const id = calldataTargets[i];
    const stat = pools.get(id)!;
    const txHash = stat.last.log.transactionHash;
    if (!txHash) continue;
    try {
      await sleep(paceMs);
      const tx = await client.getTransaction({ hash: txHash });
      const key = findPoolKeyInCalldata(tx.input, stat.id);
      if (!key) continue;
      keys.set(id, key);
      keySources.set(id, "tx calldata");
      calldataResolved++;
    } catch {
      // a single unreadable tx does not matter for the scan
    }
    if ((i + 1) % 25 === 0) {
      console.error(
        `[scan] calldata pool keys ${i + 1}/${calldataTargets.length}`,
      );
    }
  }
  if (calldataResolved > 0) {
    notes.push(
      `${calldataResolved} PoolKeys recovered from transaction calldata`,
    );
  }
  unresolved = [...pools.keys()].filter((id) => !keys.has(id));
  if (unresolved.length > 0) {
    notes.push(
      `${unresolved.length} pools could not be resolved (no Initialize log in range, not in PositionManager, key not in calldata)`,
    );
  }

  // --- Delta-hook pools ---------------------------------------------------
  const deltaPools: PoolStat[] = [];
  const flagCounts = {
    beforeSwapReturnsDelta: 0,
    afterSwapReturnsDelta: 0,
  };
  for (const stat of pools.values()) {
    const key = keys.get(stat.id.toLowerCase());
    if (!key) continue;
    const perms = hookPermissions(key.hooks);
    if (perms.beforeSwapReturnsDelta) flagCounts.beforeSwapReturnsDelta++;
    if (perms.afterSwapReturnsDelta) flagCounts.afterSwapReturnsDelta++;
    if (perms.hasSwapDelta) deltaPools.push(stat);
  }
  deltaPools.sort((a, b) => b.swaps - a.swaps);

  // Spread the sample across the busiest and the quietest delta pools. The
  // busiest pools are often not the first pool event in their block (so their
  // verdict is unknown); quiet pools give the comparable, first-in-block
  // cases. This is a sample, not a ranking.
  const sampled: PoolStat[] = [];
  let lo = 0;
  let hi = deltaPools.length - 1;
  while (sampled.length < sampleSize && lo <= hi) {
    sampled.push(deltaPools[lo++]);
    if (sampled.length < sampleSize && lo <= hi) {
      sampled.push(deltaPools[hi--]);
    }
  }
  console.error(
    `[scan] ${deltaPools.length} pools with swap-delta hooks, replaying ${sampled.length}`,
  );

  // --- Replays ------------------------------------------------------------
  const results: Array<ReplayResult | ScanError> = [];
  let clean = 0;
  let shortfall = 0;
  let unknown = 0;

  for (let i = 0; i < sampled.length; i++) {
    const stat = sampled[i];
    const key = keys.get(stat.id.toLowerCase());
    // Prefer the first swap for this pool in its block: its pre-state is
    // exactly block-1, so the quote can be a real proof rather than
    // information-only.
    const chosen = stat.firstInBlock ?? stat.last;
    const txHash = chosen.log.transactionHash;
    console.error(
      `[scan] replay ${i + 1}/${sampled.length} ${txHash} pool ${stat.id.slice(0, 12)}...`,
    );
    if (!txHash) {
      results.push({
        txHash: null,
        poolId: stat.id,
        hook: key?.hooks ?? null,
        verdict: "unknown",
        error: "swap log has no transaction hash",
      });
      unknown++;
      continue;
    }
    try {
      const result = await replayTransaction({
        client,
        chain,
        txHash,
        poolId: stat.id,
        paceMs,
      });
      result.rpc = rpcHost(rpcUrl);
      results.push(result);
      if (result.verdict === "clean") clean++;
      else if (result.verdict === "shortfall") shortfall++;
      else unknown++;
    } catch (e) {
      results.push({
        txHash,
        poolId: stat.id,
        hook: key?.hooks ?? null,
        verdict: "unknown",
        error: errorMessage(e),
      });
      unknown++;
    }
  }

  if (deltaPools.length > sampled.length) {
    notes.push(
      `${deltaPools.length - sampled.length} swap-delta pools were not sampled (cap --max ${sampleSize})`,
    );
  }
  const nativeUnknown = results.filter(
    (r) =>
      "outputCurrency" in r &&
      r.outputCurrency?.toLowerCase() ===
        "0x0000000000000000000000000000000000000000",
  ).length;
  if (nativeUnknown > 0) {
    notes.push(
      `${nativeUnknown} replays had native ETH output; public receipts have no ETH transfer logs, so those settled values are unknown`,
    );
  }
  notes.push(
    "A shortfall is only claimed when no earlier PoolManager event touched the pool in its block (poolStateUnchanged=true); even then the result is information, not proof (see NOTES.md caveats)",
  );

  const summary = {
    lane: "forensics",
    generatedAt: new Date().toISOString(),
    chain: chainName,
    chainId: chain.chainId,
    rpc: rpcHost(rpcUrl),
    blockRange: {
      from: Number(from),
      to: Number(latest),
      blocks: blockCount,
    },
    totals: {
      swaps: swapCount,
      uniquePools: pools.size,
      poolsResolved: pools.size - unresolved.length,
      poolsUnresolved: unresolved.length,
      poolsWithSwapDeltaHook: deltaPools.length,
      poolsSampled: sampled.length,
    },
    hookFlagCounts: flagCounts,
    hooksChecked: results.length,
    clean,
    shortfall,
    unknown,
    results,
    notes,
  };

  const outPath = values.out ?? `out/${chainName}-scan.json`;
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(summary, null, 2));
  console.error(`[scan] wrote ${outPath}`);

  const { results: _results, ...head } = summary;
  console.log(JSON.stringify(head, null, 2));
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(`[scan] failed: ${errorMessage(e)}`);
    process.exitCode = 1;
  });
}
