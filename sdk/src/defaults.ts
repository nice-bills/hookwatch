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
  hookWatch: "0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732" as Address,
  /** Permissionless directory of v4 hooks and their pools ("ERC-8004 for hooks"). */
  hookRegistry: "0xc462Ba172F57e8A8a735a4e9DAD296E1C550Bd2d" as Address,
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

export function defaultHookRegistry(): Address {
  return (
    (process.env.HOOKWATCH_REGISTRY as Address | undefined) ??
    (process.env.HOOK_REGISTRY_ADDRESS as Address | undefined) ??
    SEPOLIA_DEFAULTS.hookRegistry
  );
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
