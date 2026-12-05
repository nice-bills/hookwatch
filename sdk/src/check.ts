import { createPublicClient, http, type Address, type PublicClient } from "viem";
import { sepolia } from "viem/chains";
import { hookWatchAbi } from "./abi.js";
import { defaultHookWatch, defaultRpcUrl } from "./defaults.js";
import { createEnsTextReader, hookEnsName, normalizeHook, readEnsStatus } from "./ens.js";
import type {
  CheckHookOptions,
  HookCheck,
  HookRecord,
  HookStatus,
  HookStatusRecord,
  VerdictSource,
} from "./types.js";

/** Public client for a chain RPC. Sepolia is the only supported chain. */
export function createRpcClient(rpcUrl: string = defaultRpcUrl()): PublicClient {
  return createPublicClient({
    chain: { ...sepolia, rpcUrls: { default: { http: [rpcUrl] } } },
    transport: http(rpcUrl),
  }) as PublicClient;
}

/** Read IHookWatch.record(hook). Throws when the contract is not there. */
export async function readOnchainRecord(
  hook: Address,
  client: PublicClient,
  hookWatch: Address = defaultHookWatch(),
): Promise<HookRecord> {
  const record = (await client.readContract({
    address: hookWatch,
    abi: hookWatchAbi,
    functionName: "record",
    args: [hook],
  })) as unknown as HookRecord;
  return {
    cleanTrades: record.cleanTrades,
    shortfalls: record.shortfalls,
    worstGapBps: record.worstGapBps,
    lastShortfallBlock: record.lastShortfallBlock,
  };
}

/** Newest on-chain proof id for `hook`, or null. Scans back at most `maxScan` proofs. */
export async function findLastProof(
  hook: Address,
  client: PublicClient,
  hookWatch: Address = defaultHookWatch(),
  maxScan = 1000,
): Promise<number | null> {
  const count = Number(
    (await client.readContract({
      address: hookWatch,
      abi: hookWatchAbi,
      functionName: "proofCount",
    })) as bigint,
  );
  const floor = Math.max(0, count - maxScan);
  for (let id = count - 1; id >= floor; id--) {
    const proof = (await client.readContract({
      address: hookWatch,
      abi: hookWatchAbi,
      functionName: "proof",
      args: [BigInt(id)],
    })) as unknown as { hook: Address };
    if (proof.hook.toLowerCase() === hook.toLowerCase()) return id;
  }
  return null;
}

type SourceHit = {
  ens: { name: string; record: HookStatusRecord } | null;
  chain: HookRecord | null;
};

/**
 * Merge the ENS mirror and the on-chain record into one verdict.
 *
 * `flagged` wins: a stale keeper must never be able to turn a known shortfall into
 * `clean`. The on-chain record is authoritative for counts (the ENS mirror is a
 * cache); ENS is the cheap source for the last proof id.
 */
export function mergeVerdict(
  hit: SourceHit,
  fallbackLastProof: number | null = null,
): Pick<HookCheck, "status" | "cleanTrades" | "shortfalls" | "worstGapBps" | "lastProof" | "source"> {
  const { ens, chain } = hit;
  const source: VerdictSource =
    ens && chain ? "ens+onchain" : ens ? "ens" : "onchain";

  // Both sources mirror the same events. Take the larger count so a stale cache
  // can only make the record look less safe, never erase a known shortfall.
  const cleanTrades = Math.max(Number(chain?.cleanTrades ?? 0n), ens?.record.clean ?? 0);
  const shortfalls = Math.max(Number(chain?.shortfalls ?? 0n), ens?.record.shortfalls ?? 0);
  const worstGapBps = Math.max(Number(chain?.worstGapBps ?? 0n), ens?.record.worstGapBps ?? 0);

  let status: HookStatus;
  if (ens?.record.status === "flagged" || shortfalls > 0) status = "flagged";
  else if (cleanTrades > 0 || ens?.record.status === "clean") status = "clean";
  else status = "unknown";

  const lastProof =
    ens?.record.lastProof ?? (status === "flagged" ? fallbackLastProof : null);

  return {
    status,
    cleanTrades,
    shortfalls,
    worstGapBps,
    lastProof,
    source,
  };
}

/**
 * Check a hook before routing through it.
 *
 * Reads the ENS mirror (`<hook>.hooks.hookwatch.eth`) and the on-chain record, and
 * returns one verdict. `unknown` means Hook Radar has never seen the hook: it is not
 * a clean bill of health. One failed source is tolerated when the other answers.
 */
export async function checkHook(hook: string, opts: CheckHookOptions = {}): Promise<HookCheck> {
  const address = normalizeHook(hook);
  const rpcUrl = opts.rpcUrl ?? defaultRpcUrl();
  const hookWatch = opts.hookWatch ?? defaultHookWatch();
  const warn = opts.warn ?? ((message: string) => console.warn(message));
  const client = opts.publicClient ?? createRpcClient(rpcUrl);

  const ensPromise: Promise<{ name: string; record: HookStatusRecord } | null> = opts.noEns
    ? Promise.resolve(null)
    : (async () => {
        const reader =
          opts.ensReader ??
          createEnsTextReader({
            rpcUrl: opts.ensRpcUrl ?? rpcUrl,
            universalResolver: opts.universalResolver,
            warn,
          });
        return readEnsStatus(address, reader, opts.namespace);
      })();

  const ens = await ensPromise;

  let chain: HookRecord | null = null;
  try {
    chain = await readOnchainRecord(address, client, hookWatch);
  } catch (error) {
    const detail = (error as Error)?.message?.split("\n")[0] ?? String(error);
    if (!ens) {
      throw new Error(
        `cannot read Hook Radar record for ${address} at ${hookWatch} via ${rpcUrl}: ${detail}`,
      );
    }
    warn(`[hookwatch] on-chain read failed for ${address}; using ENS only: ${detail}`);
  }

  const needProofScan =
    chain != null && chain.shortfalls > 0n && ens?.record.lastProof == null;
  const fallbackLastProof = needProofScan
    ? await findLastProof(address, client, hookWatch).catch(() => null)
    : null;

  return {
    hook: address,
    ensName: hookEnsName(address, opts.namespace),
    ...mergeVerdict({ ens, chain }, fallbackLastProof),
  };
}
