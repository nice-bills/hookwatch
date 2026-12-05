import { formatUnits, type Address } from "viem";
import type { Pool, PoolKey } from "./types";

export function toPoolKey(pool: Pool): PoolKey {
  return {
    currency0: pool.currency0,
    currency1: pool.currency1,
    fee: pool.fee,
    tickSpacing: pool.tickSpacing,
    hooks: pool.hooks,
  };
}

export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/** Every transaction the agents send on Sepolia is printed as a clickable link. */
export const SEPOLIA_TX_BASE = "https://sepolia.etherscan.io/tx";

export function sepoliaTxLink(hash: string): string {
  return `${SEPOLIA_TX_BASE}/${hash}`;
}

export function formatAmount(value: bigint, decimals: number): string {
  return formatUnits(value, decimals);
}

/** 1800n -> "18.00%". */
export function bpsAsPercent(bps: bigint): string {
  return `${(Number(bps) / 100).toFixed(2)}%`;
}

export function sameAddress(a: Address, b: Address): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/**
 * True only for a contract revert: a viem `ContractFunctionRevertedError`, a
 * `ContractFunctionExecutionError` whose cause is one, or the dry-chain equivalent
 * (`execution reverted`). Transport, timeout and API errors are not reverts; callers
 * must treat those pools as unavailable rather than accusing them of refusing to quote.
 */
export function isContractRevert(error: unknown): boolean {
  let current: any = error;
  const seen = new Set<unknown>();
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if (current.name === "ContractFunctionRevertedError") return true;
    const message = typeof current.message === "string" ? current.message : "";
    if (/execution reverted/i.test(message)) return true;
    current = current.cause;
  }
  return false;
}
