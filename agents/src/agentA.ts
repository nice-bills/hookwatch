import type { Hex } from "viem";
import type { RunLogger } from "./log";
import type { ChainClient, Pool, ShortfallProofView } from "./types";
import { sepoliaTxLink, toPoolKey } from "./util";

export type CanarySwap = {
  pool: Pool;
  zeroForOne: boolean;
  quoted: bigint;
  settled: bigint;
  clean: boolean;
  gapBps: bigint;
  proofId?: bigint;
  proof?: ShortfallProofView;
  /** Set by the real client; dry mode has no transaction. */
  txHash?: Hex;
};

export type CanaryResult = {
  swaps: CanarySwap[];
  shortfalls: CanarySwap[];
};

export function gapBps(quoted: bigint, settled: bigint): bigint {
  if (quoted <= 0n || settled >= quoted) return 0n;
  return ((quoted - settled) * 10_000n) / quoted;
}

/**
 * Agent A, the canary: pays through every pool with Mode.Report. It accepts the loss
 * on purpose; the point is the on-chain proof. One JSON line per swap, including the
 * proof id and gap when a shortfall lands.
 */
export async function runCanary(opts: {
  chain: ChainClient;
  pools: Pool[];
  amountIn: bigint;
  logger: RunLogger;
  hookData?: Hex;
}): Promise<CanaryResult> {
  const swaps: CanarySwap[] = [];

  for (const pool of opts.pools) {
    const zeroForOne = pool.zeroForOne ?? true;
    const tokenIn = zeroForOne ? pool.currency0 : pool.currency1;
    await opts.chain.ensureApproval(tokenIn, opts.chain.hookWatch, opts.amountIn);

    const result = await opts.chain.guardedSwap({
      key: toPoolKey(pool),
      zeroForOne,
      amountIn: opts.amountIn,
      minOut: 0n,
      mode: "Report",
      hookData: opts.hookData,
    });

    // quoted / settled / clean all come from the GuardedSwap event in the receipt.
    // proofId comes only from ShortfallRecorded; never guess proofCount() - 1.
    const quoted = result.quoted;
    const settled = result.settled;
    const clean = result.clean;
    const gap = gapBps(quoted, settled);
    let proof: ShortfallProofView | undefined;
    const proofId = clean ? undefined : result.proofId;
    if (proofId !== undefined) {
      try {
        proof = await opts.chain.proof(proofId);
      } catch {
        // The line below still carries the proof id; a failed read is not fatal.
      }
    }

    const swap: CanarySwap = {
      pool,
      zeroForOne,
      quoted,
      settled,
      clean,
      gapBps: gap,
      proofId,
      proof,
      txHash: result.txHash,
    };
    swaps.push(swap);

    opts.logger.log("canary", "swap", {
      pool: pool.label,
      poolId: pool.poolId,
      hook: pool.hooks,
      zeroForOne,
      amountIn: opts.amountIn,
      quoted,
      settled,
      clean,
      gapBps: gap,
      shortfallBps: gap,
      // The two fields the brief asks the canary to print on a shortfall.
      ...(clean ? {} : { proofId: proofId ?? null }),
      txHash: result.txHash ?? null,
      txLink: result.txHash ? sepoliaTxLink(result.txHash) : null,
    });
  }

  const shortfalls = swaps.filter((s) => !s.clean);
  opts.logger.log("canary", "done", {
    pools: swaps.length,
    clean: swaps.length - shortfalls.length,
    shortfalls: shortfalls.length,
    proofs: shortfalls.map((s) => (s.proofId === undefined ? null : s.proofId)),
  });
  return { swaps, shortfalls };
}
