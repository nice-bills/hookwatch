/**
 * Recover the v4 PoolKey (and therefore the hook address) for a PoolId.
 *
 * Strategy, cheapest first:
 *   1. Initialize events already scanned by the caller (scan.ts).
 *   2. The swap transaction's own calldata (router-agnostic keccak match).
 *   3. PositionManager.poolKeys (only pools initialised through the
 *      PositionManager; key is truncated to bytes25 there).
 *   4. Up to four 2k-block PoolManager.Initialize lookbacks, decoded and
 *      filtered client-side (the public RPC ignores extra topic filters and
 *      caps eth_getLogs ranges, so server-side filtering is not reliable).
 *
 * The brief asks for the Initialize event; this keeps it as the public-record
 * source while still working for pools older than the RPC's eth_getLogs
 * range, which is the common case on Base.
 */

import type { Address, Hex, PublicClient } from "viem";
import { positionManagerAbi } from "./abi";
import type { ChainConfig } from "./chains";
import {
  computePoolId,
  decodeInitializeLog,
  findPoolKeyInCalldata,
  INITIALIZE_TOPIC,
  type InitializeEventArgs,
  type PoolKey,
  type RawLog,
} from "./decode";
import { errorMessage, sleep } from "./client";

export interface KeyResolution {
  key: PoolKey | null;
  source: string;
  notes: string[];
}

export interface ResolvePoolKeyOptions {
  client: PublicClient;
  chain: ChainConfig;
  poolId: Hex;
  blockNumber: bigint;
  /** Input of the swap transaction, used for the calldata search. */
  txInput?: Hex;
  /** Initialize events already fetched for the scanned block range. */
  initEvents?: InitializeEventArgs[];
  /** Optional politeness delay before each RPC request. */
  pace?: () => Promise<void>;
}

const INIT_CHUNK = 2_000n;
const INIT_CHUNKS = 4;

function idMatches(key: PoolKey, poolId: Hex): boolean {
  try {
    return computePoolId(key).toLowerCase() === poolId.toLowerCase();
  } catch {
    return false;
  }
}

function asKey(args: InitializeEventArgs): PoolKey {
  return {
    currency0: args.currency0,
    currency1: args.currency1,
    fee: args.fee,
    tickSpacing: args.tickSpacing,
    hooks: args.hooks,
  };
}

async function initializeLogs(
  client: PublicClient,
  chain: ChainConfig,
  poolId: Hex,
  fromBlock: bigint,
  toBlock: bigint,
): Promise<InitializeEventArgs[]> {
  const logs = await client.getLogs({
    address: chain.poolManager,
    fromBlock,
    toBlock,
    topics: [INITIALIZE_TOPIC],
  });
  const out: InitializeEventArgs[] = [];
  const wanted = poolId.toLowerCase();
  for (const log of logs) {
    const decoded = decodeInitializeLog(log as RawLog);
    // The public RPC ignores the topic1 filter, so filter client-side and
    // never return another pool's key.
    if (decoded && decoded.id.toLowerCase() === wanted) out.push(decoded);
  }
  return out;
}

export async function resolvePoolKey(
  opts: ResolvePoolKeyOptions,
): Promise<KeyResolution> {
  const { client, chain, poolId, blockNumber } = opts;
  const notes: string[] = [];
  const pace = opts.pace ?? (async () => {});

  if (opts.initEvents) {
    const hit = opts.initEvents.find(
      (e) => e.id.toLowerCase() === poolId.toLowerCase(),
    );
    if (hit) {
      return {
        key: asKey(hit),
        source: "PoolManager.Initialize (scanned range)",
        notes,
      };
    }
  }

  if (opts.txInput) {
    const fromCalldata = findPoolKeyInCalldata(opts.txInput, poolId);
    if (fromCalldata) {
      return { key: fromCalldata, source: "tx calldata", notes };
    }
  }

  // PositionManager keeps a poolId -> PoolKey map for pools it initialised.
  try {
    await pace();
    const res = (await client.readContract({
      address: chain.positionManager,
      abi: positionManagerAbi,
      functionName: "poolKeys",
      args: [poolId.slice(0, 52) as Hex],
    })) as unknown as readonly [Address, Address, number, number, Address];
    const key: PoolKey = {
      currency0: res[0],
      currency1: res[1],
      fee: Number(res[2]),
      tickSpacing: Number(res[3]),
      hooks: res[4],
    };
    if (key.tickSpacing !== 0 && idMatches(key, poolId)) {
      return {
        key,
        source: "PositionManager.poolKeys",
        notes,
      };
    }
  } catch (e) {
    notes.push(`PositionManager.poolKeys failed: ${errorMessage(e)}`);
  }

  // Initialize events, newest 2k-block chunks first. The public RPC ignores
  // the topic1 filter, so each chunk downloads all Initialize logs in it and
  // initializeLogs() filters client-side by pool id.
  for (let i = 0; i < INIT_CHUNKS; i++) {
    const to = blockNumber - INIT_CHUNK * BigInt(i);
    const from = to - INIT_CHUNK + 1n;
    if (to < 0n) break;
    try {
      await pace();
      const events = await initializeLogs(
        client,
        chain,
        poolId,
        from > 0n ? from : 0n,
        to,
      );
      const hit = events[0];
      if (hit) {
        return {
          key: asKey(hit),
          source: `PoolManager.Initialize (lookback ${(i + 1) * 2}k blocks)`,
          notes,
        };
      }
    } catch (e) {
      notes.push(
        `Initialize lookup chunk ${i + 1} failed: ${errorMessage(e)}`,
      );
      await sleep(250);
    }
  }

  return { key: null, source: "unresolved", notes };
}
