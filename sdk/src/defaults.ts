import type { Address } from "viem";

/** Sepolia only. There is no mainnet deployment, and writes refuse chainId 1. */
export const SEPOLIA_CHAIN_ID = 11155111;

/**
 * Addresses from the public Sepolia deployment record
 * (`deployments/11155111.json`) and `config/sepolia.json`.
 * Override any of them per call, or with the listed env vars.
 */
export const SEPOLIA_DEFAULTS = {
  chainId: SEPOLIA_CHAIN_ID,
  rpcUrl: "https://ethereum-sepolia-rpc.publicnode.com",
  hookWatch: "0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB" as Address,
  v4Quoter: "0x68aFa8b853cAa7a2D40B0F6AEE5C4DbC147C8244" as Address,
  universalResolver: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe" as Address,
  namespace: "hooks.hookwatch.eth",
} as const;

/** `hookwatch.eth` subtree that holds one subname per hook. */
export function hooksNamespace(namespace?: string): string {
  return (namespace ?? process.env.HOOKWATCH_ENS_NAMESPACE ?? SEPOLIA_DEFAULTS.namespace)
    .trim()
    .toLowerCase();
}

export function defaultRpcUrl(): string {
  return process.env.HOOKWATCH_RPC_URL ?? process.env.RPC_URL ?? SEPOLIA_DEFAULTS.rpcUrl;
}

export function defaultHookWatch(): Address {
  return (process.env.HOOKWATCH_ADDRESS as Address | undefined) ?? SEPOLIA_DEFAULTS.hookWatch;
}

export function defaultQuoter(): Address {
  return (process.env.HOOKWATCH_QUOTER as Address | undefined) ?? SEPOLIA_DEFAULTS.v4Quoter;
}

export function defaultUniversalResolver(): Address {
  return (
    (process.env.HOOKWATCH_UNIVERSAL_RESOLVER as Address | undefined) ??
    SEPOLIA_DEFAULTS.universalResolver
  );
}
