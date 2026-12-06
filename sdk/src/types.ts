import type { Address, Hex, PublicClient } from "viem";

/** A v4 PoolKey. Mirrors contracts/src/interfaces/IHookWatch.sol. */
export type PoolKey = {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
};

/**
 * Verdict for a hook.
 * - `clean`: every guarded swap through Hook Radar paid at least the quote.
 * - `flagged`: at least one guarded swap paid less than its own quote.
 * - `unknown`: Hook Radar has no record (and ENS has none). Not clean: nobody has
 *   proved anything about this hook. Refuse it, or make your own guarded swap.
 */
export type HookStatus = "clean" | "flagged" | "unknown";

/** Where a verdict's data came from. */
export type VerdictSource = "ens" | "onchain" | "ens+onchain";

export type HookRecord = {
  cleanTrades: bigint;
  shortfalls: bigint;
  worstGapBps: bigint;
  lastShortfallBlock: bigint;
};

export type HookCheck = {
  hook: Address;
  status: HookStatus;
  cleanTrades: number;
  shortfalls: number;
  worstGapBps: number;
  /** Latest shortfall proof id, or null when the hook has no proof. */
  lastProof: number | null;
  source: VerdictSource;
  /** `<hook>.hooks.hookwatch.eth` (or the configured namespace). */
  ensName: string;
};

export type HookStatusRecord = {
  status: "clean" | "flagged";
  clean: number;
  shortfalls: number;
  worstGapBps: number;
  lastProof: number | null;
};

export type ShortfallProof = {
  proofId: number;
  hook: Address;
  poolId: Hex;
  trader: Address;
  zeroForOne: boolean;
  amountIn: bigint;
  quoted: bigint;
  settled: bigint;
  /** (quoted - settled) * 10_000 / quoted, 0 when quoted is 0. */
  gapBps: number;
  blockNumber: number;
};

export type SwapMode = "protect" | "report";

export type GuardedSwapOptions = {
  key: PoolKey;
  zeroForOne: boolean;
  amountIn: bigint;
  /** Slippage guard on the settled output. Defaults to 0. */
  minOut?: bigint;
  /** Defaults to "protect": a shortfall reverts instead of being recorded. */
  mode?: SwapMode;
  hookData?: Hex;
  /** Defaults to the Sepolia deployment (or $HOOKWATCH_ADDRESS). */
  hookWatch?: Address;
  /** Reuse a client; otherwise derived from the wallet's transport. */
  publicClient?: PublicClient;
};

export type GuardedSwapOutcome = {
  quoted: bigint;
  settled: bigint;
  clean: boolean;
  /** Set only when the swap recorded a shortfall (Report mode). */
  proofId?: number;
  txHash: Hex;
};

export type ListProofsOptions = {
  rpcUrl?: string;
  hookWatch?: Address;
  publicClient?: PublicClient;
};

export type WatchShortfallsOptions = ListProofsOptions & {
  /** Poll interval in ms. Defaults to 4000. */
  pollMs?: number;
  /** First proof id to emit. Defaults to the current proofCount (new proofs only). */
  from?: number;
  /** One-line warning sink for failed polls; defaults to console.warn. */
  onError?: (message: string) => void;
};

/** One HookRegistry entry: a hook's identity record. */
export type HookRegistryEntry = {
  hook: Address;
  /** The address that listed the hook; the only one that may add pools. */
  registrant: Address;
  /** Unix timestamp (uint64) of the listing. */
  registeredAt: number;
  /** Short human name, 1..32 bytes on chain. */
  name: string;
  /** Free-form description, at most 280 bytes on chain. */
  description: string;
};

/** A registry entry plus its pools, ENS name and optional HookWatch verdict. */
export type ListedHook = HookRegistryEntry & {
  pools: PoolKey[];
  /** `<hook>.hooks.hookwatch.eth` (or the configured namespace). */
  ensName: string;
  /** Null unless status checking was requested (and the read succeeded). */
  check: HookCheck | null;
};

export type ListHooksOptions = {
  rpcUrl?: string;
  /** HookRegistry address. Defaults to Sepolia (or $HOOKWATCH_REGISTRY). */
  registry?: Address;
  /** Reuse a client instead of creating one from rpcUrl. */
  publicClient?: PublicClient;
  /** Also run checkHook for every entry. Defaults to false. */
  checkStatus?: boolean;
  /** Override the status reader (useful for tests). */
  check?: (hook: Address) => Promise<HookCheck>;
  hookWatch?: Address;
  ensRpcUrl?: string;
  namespace?: string;
  universalResolver?: Address;
  /** Status checks skip ENS and read only the on-chain record. */
  noEns?: boolean;
  /** One-line warning sink for a failed status check; defaults to console.warn. */
  warn?: (message: string) => void;
};

export type GetHookEntryOptions = Omit<ListHooksOptions, "checkStatus"> & {
  checkStatus?: boolean;
};

/** Input to the unsigned `register` calldata builder. */
export type RegisterHookInput = {
  hook: Address | string;
  name: string;
  description?: string;
  pools?: readonly PoolKey[];
  /** HookRegistry address. Defaults to Sepolia (or $HOOKWATCH_REGISTRY). */
  registry?: Address;
};

export type RegisterHookCalldata = {
  to: Address;
  data: Hex;
};

export type CheckHookOptions = {
  rpcUrl?: string;
  hookWatch?: Address;
  /** Separate ENS RPC. Defaults to rpcUrl. */
  ensRpcUrl?: string;
  /** ENS namespace. Defaults to $HOOKWATCH_ENS_NAMESPACE or hooks.hookwatch.eth. */
  namespace?: string;
  /** ENS Universal Resolver on Sepolia. */
  universalResolver?: Address;
  /** Reuse a client instead of creating one from rpcUrl. */
  publicClient?: PublicClient;
  /** Override ENS text reads (useful for tests). */
  ensReader?: EnsTextReader;
  /** Skip ENS entirely and read only the on-chain record. */
  noEns?: boolean;
  /** One-line warning sink for a failed source; defaults to console.warn. */
  warn?: (message: string) => void;
};

export type EnsTextReader = (name: string, key: string) => Promise<string | null>;

/** The Hook Radar "shortfall" revert, translated into a JS error. */
export class ShortfallError extends Error {
  constructor(
    readonly hook: Address,
    readonly quoted: bigint,
    readonly settled: bigint,
  ) {
    super(`Hook Radar Shortfall(${hook}, quoted=${quoted}, settled=${settled})`);
    this.name = "ShortfallError";
  }
}
