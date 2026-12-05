import { createPublicClient, http, type Address } from "viem";
import { sepolia } from "viem/chains";
import { getEnsText, normalize } from "viem/ens";

/** Default subtree that holds one subname per hook (same as the ENS lane). */
export const DEFAULT_HOOKS_NAMESPACE = "hooks.hookwatch.eth";

/** Namespace is configurable so a fork run can use its own root. */
export function hooksNamespace(): string {
  const raw = process.env.HOOKWATCH_ENS_NAMESPACE ?? DEFAULT_HOOKS_NAMESPACE;
  return normalize(raw.trim().toLowerCase());
}

/**
 * `<lowercase hook hex, no 0x>.${namespace}` — identical to `hookName` in
 * `ens/src/names.ts`, so the agents and the keeper agree on every name.
 */
export function hookEnsName(hook: string, namespace: string = hooksNamespace()): string {
  const label = String(hook).trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{40}$/.test(label)) throw new Error(`invalid hook address: ${hook}`);
  return `${label}.${normalize(namespace.trim().toLowerCase())}`;
}

/** Deliberately Sepolia (id 11155111), never Ethereum mainnet. */
export const ENS_CHAIN = { ...sepolia, id: 11155111 };

export const DEFAULT_ENS_RPC = "http://127.0.0.1:8547";

export type EnsTextGetter = (name: string, key: string) => Promise<string | null>;

export type CreateEnsTextGetterOptions = {
  /** ENS_RPC_URL, defaulting to the anvil fork RPC. Never mainnet. */
  rpcUrl?: string;
  universalResolver?: Address;
  /** One-line warning sink; defaults to console.warn. */
  warn?: (message: string) => void;
};

/**
 * Reads ENS text records through the Universal Resolver on Sepolia. A failed read is
 * logged once as a single line and returns null, so the caller falls back to the
 * on-chain record instead of failing silently.
 */
export function createEnsTextGetter(opts: CreateEnsTextGetterOptions = {}): EnsTextGetter {
  const rpcUrl = opts.rpcUrl ?? process.env.ENS_RPC_URL ?? process.env.RPC_URL ?? DEFAULT_ENS_RPC;
  const warn = opts.warn ?? ((message: string) => console.warn(message));
  const chain = { ...ENS_CHAIN, rpcUrls: { default: { http: [rpcUrl] } } };
  const client = createPublicClient({ chain, transport: http(rpcUrl) });

  return async (name: string, key: string) => {
    try {
      return await getEnsText(client, {
        name,
        key,
        universalResolverAddress: opts.universalResolver,
      });
    } catch (error) {
      const detail = (error as Error)?.message?.split("\n")[0] ?? String(error);
      warn(`[ens] ${key} read failed for ${name} via ${rpcUrl}: ${detail}`);
      return null;
    }
  };
}
