import type { Address, Hex } from "viem";

/** A v4 PoolKey. Mirrors contracts/src/interfaces/IHookWatch.sol. */
export type PoolKey = {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
};

/** A deployed pool: PoolKey fields are flattened, as written by the deploy lane. */
export type Pool = PoolKey & {
  poolId: Hex;
  label: string;
  /** Dry mode only: output units per 1e18 input units. Defaults to 1:1. */
  quoteOutPer1e18?: bigint;
  /** Dry mode only: settled output as a share of quoted, e.g. 8200 = 82%. Defaults to 10000. */
  settlementBps?: number;
  /** Which way the agents swap by default. Defaults to token0 -> token1. */
  zeroForOne?: boolean;
};

export type TokenInfo = {
  address: Address;
  symbol: string;
  decimals: number;
};

export type HookInfo = {
  address: Address;
  label?: string;
  ensName?: string;
  /** Dry mode only: the value a `hookwatch.status` ENS text record would hold. */
  ensStatus?: string;
};

export type Deployment = {
  chainId: number;
  tokens: Record<string, TokenInfo>;
  hookWatch: Address;
  hooks: HookInfo[];
  pools: Pool[];
  /** Where this deployment came from, for logs. */
  source: string;
};

/** Mirrors IHookWatch.HookRecord (bigints for viem compatibility). */
export type HookRecordView = {
  cleanTrades: bigint;
  shortfalls: bigint;
  worstGapBps: bigint;
  lastShortfallBlock: bigint;
};

/** Mirrors IHookWatch.ShortfallProof. */
export type ShortfallProofView = {
  proofId: bigint;
  hook: Address;
  poolId: Hex;
  trader: Address;
  zeroForOne: boolean;
  amountIn: bigint;
  quoted: bigint;
  settled: bigint;
  blockNumber: bigint;
};

export type GuardedSwapArgs = {
  key: PoolKey;
  zeroForOne: boolean;
  amountIn: bigint;
  minOut: bigint;
  mode: "Report" | "Protect";
  hookData?: Hex;
};

export type GuardedSwapResult = {
  /** From the GuardedSwap event (or the same computation in DryChain), never guessed. */
  quoted: bigint;
  settled: bigint;
  clean: boolean;
  txHash?: Hex;
  /** From ShortfallRecorded only; undefined when no proof was recorded. */
  proofId?: bigint;
};

/**
 * Every chain interaction the agents need. `DryChain` (fixture, no network) and
 * `ViemChain` (local anvil fork) both implement it, so agent logic is identical in
 * the demo and in a real local run.
 */
export interface ChainClient {
  readonly kind: "dry" | "viem";
  readonly hookWatch: Address;
  /** Owner of the swap output; the account that approves and swaps. */
  account(): Address;
  record(hook: Address): Promise<HookRecordView>;
  isFlagged(hook: Address): Promise<boolean>;
  proof(id: bigint): Promise<ShortfallProofView>;
  proofCount(): Promise<bigint>;
  hooksSeen(): Promise<Address[]>;
  quote(key: PoolKey, zeroForOne: boolean, amountIn: bigint, hookData?: Hex): Promise<bigint>;
  guardedSwap(args: GuardedSwapArgs): Promise<GuardedSwapResult>;
  balanceOf(token: Address, owner: Address): Promise<bigint>;
  ensureApproval(token: Address, spender: Address, amount: bigint): Promise<void>;
  /**
   * Live mode only: mint demo TestTokens to the wallet when it has none. TestToken's
   * `mint` is deployer-only, so this throws NotDeployer for any other wallet.
   */
  mintTestToken?(token: Address, to: Address, amount: bigint): Promise<void>;
}

export const ZERO_RECORD: HookRecordView = {
  cleanTrades: 0n,
  shortfalls: 0n,
  worstGapBps: 0n,
  lastShortfallBlock: 0n,
};

export const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

export function isZeroAddress(address: Address): boolean {
  return address.toLowerCase() === ZERO_ADDRESS;
}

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
