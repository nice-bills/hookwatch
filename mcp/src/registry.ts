import {
  createPublicClient,
  getAddress,
  http,
  isAddress,
  parseAbi,
  type Address,
  type PublicClient,
} from "viem";
import { sepolia } from "viem/chains";
import { SEPOLIA_DEFAULTS, type PoolKey } from "@hookwatch/sdk";

/**
 * HookRegistry: "ERC-8004 for Uniswap v4 hooks".
 *
 * Identity is a registry entry plus an ENS name, reputation is the on-chain
 * `ShortfallProof` record, validation is the live in-swap check. The contract is
 * deployed separately and its address is injected with `HOOK_REGISTRY_ADDRESS`.
 * `DEFAULT_REGISTRY_ADDRESS` is the live Sepolia registry; the zero address means "not
 * deployed": every reader treats it as an empty registry, never as an error.
 */

export const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

/** Filled in by the orchestrator once the contract is deployed. */
export const DEFAULT_REGISTRY_ADDRESS: Address = "0xc462Ba172F57e8A8a735a4e9DAD296E1C550Bd2d";

export type RegistryEntry = {
  hook: Address;
  registrant: Address;
  registeredAt: bigint;
  name: string;
  description: string;
};

/** One registry read: every entry and each entry's pools, keyed by lowercase hook. */
export type RegistrySnapshot = {
  address: Address;
  deployed: boolean;
  entries: RegistryEntry[];
  pools: Map<string, PoolKey[]>;
  /** Set when the registry is deployed but could not be read. */
  error?: string;
};

export type RegistryReadClient = Pick<PublicClient, "readContract">;

export type LoadRegistryOptions = {
  address?: Address;
  client?: RegistryReadClient;
  rpcUrl?: string;
};

/** The registry address from `HOOK_REGISTRY_ADDRESS`, or the zero address. */
export function registryAddress(): Address {
  const raw = (process.env.HOOK_REGISTRY_ADDRESS ?? "").trim();
  return isAddress(raw, { strict: false }) ? getAddress(raw) : DEFAULT_REGISTRY_ADDRESS;
}

/** Zero means not deployed: callers must treat the registry as empty, not broken. */
export function registryDeployed(address: Address = registryAddress()): boolean {
  return address.toLowerCase() !== ZERO_ADDRESS;
}

export const REGISTRY_ABI = parseAbi([
  "function count() view returns (uint256)",
  "function entryAt(uint256 index) view returns ((address hook, address registrant, uint64 registeredAt, string name, string description))",
  "function entryOf(address hook) view returns ((address hook, address registrant, uint64 registeredAt, string name, string description) entry, bool exists)",
  "function poolsOf(address hook) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)[])",
]);

/** An empty answer for a registry that is not deployed (or is unreachable). */
export function emptyRegistry(
  address: Address = registryAddress(),
  error?: string,
): RegistrySnapshot {
  return {
    address,
    deployed: registryDeployed(address),
    entries: [],
    pools: new Map(),
    ...(error ? { error } : {}),
  };
}

/**
 * Read the whole registry: `count()`, then `entryAt(i)` for every entry, then
 * `poolsOf(hook)` for every entry. Returns an empty snapshot when not deployed.
 */
export async function loadRegistry(options: LoadRegistryOptions = {}): Promise<RegistrySnapshot> {
  const address = options.address ?? registryAddress();
  if (!registryDeployed(address)) return emptyRegistry(address);

  const client =
    options.client ??
    (createPublicClient({
      chain: sepolia,
      transport: http(
        options.rpcUrl ??
          process.env.SEPOLIA_RPC_URL ??
          process.env.RPC_URL ??
          SEPOLIA_DEFAULTS.rpcUrl,
        { timeout: 12_000 },
      ),
    }) as unknown as RegistryReadClient);

  try {
    const count = Number(
      await client.readContract({
        address,
        abi: REGISTRY_ABI,
        functionName: "count",
      }),
    );
    const entries: RegistryEntry[] = [];
    for (let index = 0; index < count; index++) {
      try {
        const raw = await client.readContract({
          address,
          abi: REGISTRY_ABI,
          functionName: "entryAt",
          args: [BigInt(index)],
        });
        const entry = toEntry(raw);
        if (entry) entries.push(entry);
      } catch {
        // One unreadable entry must not hide the rest of the directory.
      }
    }

    const pools = new Map<string, PoolKey[]>();
    for (const entry of entries) {
      try {
        const raw = await client.readContract({
          address,
          abi: REGISTRY_ABI,
          functionName: "poolsOf",
          args: [entry.hook],
        });
        pools.set(entry.hook.toLowerCase(), toPoolKeys(raw));
      } catch {
        pools.set(entry.hook.toLowerCase(), []);
      }
    }

    return { address, deployed: true, entries, pools };
  } catch (error) {
    return emptyRegistry(address, firstLine(error));
  }
}

function toEntry(raw: unknown): RegistryEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const hook = asAddress(value.hook);
  const registrant = asAddress(value.registrant);
  if (!hook || !registrant) return null;
  let registeredAt: bigint;
  try {
    registeredAt = BigInt(value.registeredAt as bigint | number | string);
  } catch {
    registeredAt = 0n;
  }
  return {
    hook,
    registrant,
    registeredAt,
    name: typeof value.name === "string" ? value.name : "",
    description: typeof value.description === "string" ? value.description : "",
  };
}

function toPoolKeys(raw: unknown): PoolKey[] {
  if (!Array.isArray(raw)) return [];
  const out: PoolKey[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const value = item as Record<string, unknown>;
    const currency0 = asAddress(value.currency0);
    const currency1 = asAddress(value.currency1);
    const hooks = asAddress(value.hooks);
    const fee = Number(value.fee);
    const tickSpacing = Number(value.tickSpacing);
    if (!currency0 || !currency1 || !hooks) continue;
    if (!Number.isInteger(fee) || fee < 0 || fee > 1_000_000) continue;
    if (!Number.isInteger(tickSpacing) || tickSpacing === 0) continue;
    out.push({ currency0, currency1, fee, tickSpacing, hooks });
  }
  return out;
}

function asAddress(value: unknown): Address | null {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) return null;
  return getAddress(value);
}

function firstLine(error: unknown): string {
  const message = (error as Error)?.message ?? String(error);
  return message.split("\n")[0] ?? message;
}
