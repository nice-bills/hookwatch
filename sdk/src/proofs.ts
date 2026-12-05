import type { Address, Hex, PublicClient } from "viem";
import { hookWatchAbi } from "./abi.js";
import { defaultHookWatch, defaultRpcUrl } from "./defaults.js";
import { createRpcClient } from "./check.js";
import type { ListProofsOptions, ShortfallProof, WatchShortfallsOptions } from "./types.js";

type RawProof = {
  hook: Address;
  poolId: Hex;
  trader: Address;
  zeroForOne: boolean;
  amountIn: bigint;
  quoted: bigint;
  settled: bigint;
  blockNumber: bigint;
};

/** Read one proof by id. */
export async function getProof(
  proofId: number,
  opts: ListProofsOptions = {},
): Promise<ShortfallProof> {
  const client = opts.publicClient ?? createRpcClient(opts.rpcUrl ?? defaultRpcUrl());
  return readProof(client, opts.hookWatch ?? defaultHookWatch(), BigInt(proofId));
}

/** Read every shortfall proof Hook Radar has recorded, oldest first. */
export async function listProofs(opts: ListProofsOptions = {}): Promise<ShortfallProof[]> {
  const client = opts.publicClient ?? createRpcClient(opts.rpcUrl ?? defaultRpcUrl());
  const hookWatch = opts.hookWatch ?? defaultHookWatch();
  const count = Number(await readProofCount(client, hookWatch));
  const proofs: ShortfallProof[] = [];
  for (let id = 0; id < count; id++) {
    proofs.push(await readProof(client, hookWatch, BigInt(id)));
  }
  return proofs;
}

/**
 * Poll for newly recorded shortfalls and call `cb` for each one, oldest first.
 * Returns a stop function. Starts from the current proofCount unless `from` is set,
 * so you see new proofs only, never the whole history.
 */
export function watchShortfalls(
  cb: (proof: ShortfallProof) => void,
  opts: WatchShortfallsOptions = {},
): () => void {
  const client = opts.publicClient ?? createRpcClient(opts.rpcUrl ?? defaultRpcUrl());
  const hookWatch = opts.hookWatch ?? defaultHookWatch();
  const pollMs = opts.pollMs ?? 4000;
  const onError = opts.onError ?? ((message: string) => console.warn(message));
  let next: number | null = opts.from ?? null;
  let running = false;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (running || stopped) return;
    running = true;
    try {
      if (next === null) {
        next = Number(await readProofCount(client, hookWatch));
        return;
      }
      const count = Number(await readProofCount(client, hookWatch));
      while (next < count && !stopped) {
        const proof = await readProof(client, hookWatch, BigInt(next));
        next += 1;
        cb(proof);
      }
    } catch (error) {
      const detail = (error as Error)?.message?.split("\n")[0] ?? String(error);
      onError(`[hookwatch] shortfall watch failed: ${detail}`);
    } finally {
      running = false;
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), pollMs);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

async function readProofCount(client: PublicClient, hookWatch: Address): Promise<bigint> {
  return (await client.readContract({
    address: hookWatch,
    abi: hookWatchAbi,
    functionName: "proofCount",
  })) as bigint;
}

async function readProof(
  client: PublicClient,
  hookWatch: Address,
  id: bigint,
): Promise<ShortfallProof> {
  const proof = (await client.readContract({
    address: hookWatch,
    abi: hookWatchAbi,
    functionName: "proof",
    args: [id],
  })) as unknown as RawProof;
  const gapBps =
    proof.quoted === 0n ? 0 : Number(((proof.quoted - proof.settled) * 10_000n) / proof.quoted);
  return {
    proofId: Number(id),
    hook: proof.hook,
    poolId: proof.poolId,
    trader: proof.trader,
    zeroForOne: proof.zeroForOne,
    amountIn: proof.amountIn,
    quoted: proof.quoted,
    settled: proof.settled,
    gapBps,
    blockNumber: Number(proof.blockNumber),
  };
}
