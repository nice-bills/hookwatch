/**
 * Rotating free public-RPC pool for the wide Base scan.
 *
 * No keys, no paid plans. Endpoints are tried in order and a failing endpoint
 * is put on a short cooldown so one rate-limited provider cannot stall a long
 * scan. `eth_getLogs` ranges are split when a provider caps them, and every
 * request is paced so the scan stays a polite public-RPC citizen.
 */

import { createPublicClient, http, type PublicClient } from "viem";
import type { ChainConfig } from "./chains";
import { errorMessage, sleep } from "./client";

export interface RpcEndpointStat {
  url: string;
  requests: number;
  ok: number;
  failed: number;
  lastError: string | null;
}

interface EndpointState {
  url: string;
  client: PublicClient;
  requests: number;
  ok: number;
  failed: number;
  consecutiveFailures: number;
  cooldownUntil: number;
  lastError: string | null;
}

export const FREE_BASE_RPCS = [
  "https://base-rpc.publicnode.com",
  "https://base.gateway.tenderly.co",
  "https://base.drpc.org",
  "https://1rpc.io/base",
  "https://mainnet.base.org",
  "https://base.llamarpc.com",
];

export function isRateLimitError(error: unknown): boolean {
  const m = errorMessage(error).toLowerCase();
  return (
    m.includes("rate limit") ||
    m.includes("too many requests") ||
    m.includes("request limit reached") ||
    m.includes("429") ||
    m.includes("capacity") ||
    m.includes("exceeded") ||
    m.includes("quota")
  );
}

export function isRangeError(error: unknown): boolean {
  const m = errorMessage(error).toLowerCase();
  return (
    m.includes("block range") ||
    m.includes("max results") ||
    m.includes("limited to") ||
    m.includes("exceed maximum") ||
    m.includes("ranges over")
  );
}

const TRANSPORT_ERROR_HINTS = [
  "timeout",
  "timed out",
  "fetch failed",
  "network",
  "econnreset",
  "econrefused",
  "socket",
  "http request failed",
  "429",
  "502",
  "503",
  "504",
];

/**
 * True when a failed `eth_call` is the contract reverting, which is a real
 * answer (the quoter or hook refused) rather than a broken endpoint. Those must
 * not rotate the whole pool into cooldown: a hook that reverts on every node
 * would otherwise stall the scan.
 *
 * Missing archive state and rate limits are NOT reverts; another endpoint (or a
 * later retry) can still succeed.
 */
export function isExecutionRevert(error: unknown): boolean {
  if (isRateLimitError(error)) return false;
  const m = errorMessage(error).toLowerCase();
  if (
    m.includes("missing trie node") ||
    m.includes("historical state") ||
    m.includes("archive") ||
    m.includes("header not found") ||
    m.includes("could not decode")
  ) {
    return false;
  }
  if (TRANSPORT_ERROR_HINTS.some((hint) => m.includes(hint))) return false;
  return (
    m.includes("execution reverted") ||
    m.includes("revert") ||
    m.includes("vm exception") ||
    m.includes("contract function execution")
  );
}

export interface RpcPoolOptions {
  /** Politeness delay before every RPC request. */
  paceMs?: number;
  /** How many full passes over the endpoint list to make. */
  passes?: number;
}

export class RpcPool {
  readonly chain: ChainConfig;
  private endpoints: EndpointState[];
  private paceMs: number;
  private passes: number;
  /** Rotating cursor for general (non-log) calls. */
  private cursor = 0;

  constructor(
    chain: ChainConfig,
    urls: string[] = [],
    opts: RpcPoolOptions = {},
  ) {
    this.chain = chain;
    this.paceMs = opts.paceMs ?? 120;
    this.passes = opts.passes ?? 2;
    const ordered =
      urls.length > 0
        ? urls
        : [chain.rpcUrl, ...chain.fallbackRpcUrls, ...FREE_BASE_RPCS];
    const unique: string[] = [];
    for (const url of ordered) {
      if (!unique.includes(url)) unique.push(url);
    }
    this.endpoints = unique.map((url) => ({
      url,
      client: createPublicClient({
        transport: http(url, {
          timeout: 90_000,
          retryCount: 0,
          maxResponseBodySize: 64 * 1024 * 1024,
        }),
      }),
      requests: 0,
      ok: 0,
      failed: 0,
      consecutiveFailures: 0,
      cooldownUntil: 0,
      lastError: null,
    }));
  }

  stats(): RpcEndpointStat[] {
    return this.endpoints.map((e) => ({
      url: e.url,
      requests: e.requests,
      ok: e.ok,
      failed: e.failed,
      lastError: e.lastError,
    }));
  }

  /** Clear cooldowns between phases (e.g. after an archive-limited log scan). */
  resetCooldowns(): void {
    for (const endpoint of this.endpoints) {
      endpoint.cooldownUntil = 0;
      endpoint.consecutiveFailures = 0;
    }
  }

  /**
   * Send one JSON-RPC request, rotating endpoints on failure.
   *
   * `preferLogs` keeps `eth_getLogs` on the endpoint with the widest range
   * first (publicnode), because the other free endpoints cap ranges at 50-100
   * blocks and would turn one request into hundreds.
   */
  async request(
    method: string,
    params: unknown[],
    opts: { preferLogs?: boolean } = {},
  ): Promise<any> {
    return this.execute(
      (client) => (client.request as any)({ method, params }),
      method,
      opts,
    );
  }

  /**
   * Run a viem client operation against the endpoint rotation. Formatted
   * viem results (bigints, decoded receipts) are preserved.
   */
  private async execute<T>(
    fn: (client: PublicClient) => Promise<T>,
    label: string,
    opts: { preferLogs?: boolean; revertAsResult?: boolean } = {},
  ): Promise<T> {
    const errors: string[] = [];
    const order = this.endpointOrder(opts.preferLogs ?? false);

    for (let pass = 0; pass < this.passes; pass++) {
      for (const state of order) {
        const now = Date.now();
        if (state.cooldownUntil > now) {
          continue;
        }
        if (this.paceMs > 0) await sleep(this.paceMs);
        state.requests++;
        try {
          const result = await fn(state.client);
          state.ok++;
          state.consecutiveFailures = 0;
          return result;
        } catch (e) {
          // A contract revert is an answer, not an endpoint failure. Return an
          // empty call result so the caller records "quote reverted" without
          // putting every endpoint into cooldown.
          if (opts.revertAsResult && isExecutionRevert(e)) {
            state.ok++;
            state.consecutiveFailures = 0;
            return { data: "0x" } as T;
          }
          state.failed++;
          state.consecutiveFailures++;
          state.lastError = errorMessage(e);
          errors.push(`${new URL(state.url).host}: ${state.lastError}`);
          // Rate limits get a real backoff; other errors a shorter one.
          const base = isRateLimitError(e) ? 4_000 : 1_500;
          const cooldown = Math.min(
            45_000,
            base * Math.max(1, state.consecutiveFailures),
          );
          state.cooldownUntil = Date.now() + cooldown;
        }
      }
      // Every endpoint is cooling down: wait for the earliest one.
      if (pass < this.passes - 1) {
        const wait = Math.min(
          ...order.map((s) => Math.max(0, s.cooldownUntil - Date.now())),
        );
        if (wait > 0) await sleep(Math.min(wait, 15_000));
      }
    }
    throw new Error(`all RPCs failed for ${label}: ${errors.slice(-5).join(" | ")}`);
  }

  private endpointOrder(preferLogs: boolean): EndpointState[] {
    if (!preferLogs) {
      // Round-robin the list, starting at the rotating cursor.
      const rotated = [
        ...this.endpoints.slice(this.cursor),
        ...this.endpoints.slice(0, this.cursor),
      ];
      this.cursor = (this.cursor + 1) % this.endpoints.length;
      return rotated;
    }
    // Logs: publicnode first (50k-block range), tenderly next (1k-block
    // range), then the rest (50-100 block ranges). This keeps one transient
    // publicnode failure from turning the scan into thousands of requests.
    const wide = this.endpoints.find((e) =>
      e.url.includes("publicnode"),
    );
    const medium = this.endpoints.find((e) =>
      e.url.includes("tenderly"),
    );
    const rest = this.endpoints.filter((e) => e !== wide && e !== medium);
    return [...(wide ? [wide] : []), ...(medium ? [medium] : []), ...rest];
  }

  /**
   * `eth_getLogs` over a range, splitting the range when a provider caps the
   * result count or the block span. Returns raw (unformatted) logs.
   */
  async getLogsRange(
    address: string,
    topics: Array<string | null>,
    fromBlock: bigint,
    toBlock: bigint,
    opts: { chunkBlocks?: bigint; maxDepth?: number; onChunk?: (n: number) => void } = {},
  ): Promise<any[]> {
    const chunk = opts.chunkBlocks ?? 10_000n;
    const maxDepth = opts.maxDepth ?? 16;
    const out: any[] = [];
    let chunks = 0;
    for (let start = fromBlock; start <= toBlock; start += chunk) {
      const end = start + chunk - 1n > toBlock ? toBlock : start + chunk - 1n;
      const logs = await this.getLogsSplit(
        address,
        topics,
        start,
        end,
        maxDepth,
        (n) => {
          chunks += n;
        },
      );
      out.push(...logs);
      opts.onChunk?.(chunks);
    }
    return out;
  }

  private async getLogsSplit(
    address: string,
    topics: Array<string | null>,
    fromBlock: bigint,
    toBlock: bigint,
    depth: number,
    onSplit: (n: number) => void,
  ): Promise<any[]> {
    const toHex = (v: bigint) => `0x${v.toString(16)}`;
    try {
      return await this.request(
        "eth_getLogs",
        [
          {
            address,
            topics,
            fromBlock: toHex(fromBlock),
            toBlock: toHex(toBlock),
          },
        ],
        { preferLogs: true },
      );
    } catch (e) {
      // Split any failing range that is still large enough to be useful.
      // A 50k request that hits a transient provider error becomes two 25k
      // requests; at ~1k blocks the tenderly fallback can serve it.
      if (depth > 0 && toBlock - fromBlock >= 1_000n) {
        onSplit(1);
        const mid = fromBlock + (toBlock - fromBlock) / 2n;
        const left = await this.getLogsSplit(
          address,
          topics,
          fromBlock,
          mid,
          depth - 1,
          onSplit,
        );
        const right = await this.getLogsSplit(
          address,
          topics,
          mid + 1n,
          toBlock,
          depth - 1,
          onSplit,
        );
        return [...left, ...right];
      }
      throw e;
    }
  }

  /** Batched read-only `eth_call` through Multicall3. */
  async multicall(args: {
    multicallAddress: string;
    allowFailure?: boolean;
    contracts: unknown[];
  }): Promise<any[]> {
    return this.execute(
      (client) => client.multicall(args as any) as Promise<any[]>,
      "eth_call (multicall3)",
    );
  }

  /** A client-shaped object so replayTransaction can share the rotation. */
  asReplayClient(): any {    return {
      request: (args: any) => this.request(args.method, args.params),
      getTransaction: (args: any) =>
        this.execute((c) => c.getTransaction(args), "eth_getTransactionByHash"),
      getTransactionReceipt: (args: any) =>
        this.execute(
          (c) => c.getTransactionReceipt(args),
          "eth_getTransactionReceipt",
        ),
      getLogs: async (args: any) => {
        return this.getLogsRange(
          args.address,
          args.topics ?? [],
          BigInt(args.fromBlock),
          BigInt(args.toBlock),
          { chunkBlocks: 10_000n },
        );
      },
      call: (args: any) =>
        this.execute((c) => c.call(args), "eth_call", {
          revertAsResult: true,
        }),
      readContract: (args: any) =>
        this.execute((c) => c.readContract(args), "eth_call"),
    };
  }
}
