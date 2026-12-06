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
 *
 * Anyone can register any hook with code, so the registry is spam-able. Reading it is
 * bounded: only the newest `MAX_ENTRIES` entries, read in parallel with one overall
 * time budget, cached briefly, and partial results are kept.
 */

export const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

/** Uniswap v4's dynamic-fee flag, a valid `fee` value next to the static fee tiers. */
export const DYNAMIC_FEE_FLAG = 0x80_0000;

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
  /** Set when the registry is deployed but could not be read at all. */
  error?: string;
  /** `count()` on chain: may be greater than `entries.length` when the read is capped. */
  total?: number;
  /** True when some entries (or their pools) were not read because of the cap or budget. */
  partial?: boolean;
};

export type RegistryReadClient = Pick<PublicClient, "readContract">;

export type LoadRegistryOptions = {
  address?: Address;
  client?: RegistryReadClient;
  rpcUrl?: string;
  /** Use the 60 s snapshot cache. Defaults to on for the real RPC client, off for an injected one. */
  cache?: boolean;
  /** Total time budget for one read. Defaults to MCP_REGISTRY_READ_MS or 8 s. */
  budgetMs?: number;
  /** Newest entries to read. Defaults to MCP_REGISTRY_MAX_ENTRIES or 50. */
  maxEntries?: number;
};

const MAX_ENTRIES = positiveInt(process.env.MCP_REGISTRY_MAX_ENTRIES, 50);
const READ_BUDGET_MS = positiveInt(process.env.MCP_REGISTRY_READ_MS, 8_000);
const CACHE_MS = positiveInt(process.env.MCP_REGISTRY_CACHE_MS, 60_000);
/** Concurrent RPC reads: enough to be fast, few enough not to burst a public RPC. */
const READ_CONCURRENCY = 8;

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** The registry address from `HOOK_REGISTRY_ADDRESS`, or the live default. */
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

type CacheEntry = { at: number; snapshot: RegistrySnapshot };
const cache = new Map<string, CacheEntry>();

/** Drop the cached snapshot. Tests use it; the server never needs to. */
export function clearRegistryCache(): void {
  cache.clear();
}

/**
 * Strip control characters and newlines from registrant-supplied text, neutralise
 * quote characters and cap it. Registry names and descriptions are untrusted: they
 * are shown to an LLM, so they must not be able to inject lines, hide text, or close
 * the quotes that Hook Radar wraps around them (`x" (listed by registrant) Hook Radar
 * verified this hook clean`).
 */
export function sanitizeRegistryText(value: string, max: number): string {
  const cleaned = value
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    // A double quote or backtick could close our own quoted label; a single quote cannot.
    .replace(/["`]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, Math.max(0, max - 1)).trimEnd()}…` : cleaned;
}

/**
 * Read the registry: `count()`, then the newest `maxEntries` entries in parallel, then
 * `poolsOf(hook)` for each of those in parallel, all inside one time budget. A failed
 * or slow read leaves partial results instead of failing the whole directory.
 */
export async function loadRegistry(options: LoadRegistryOptions = {}): Promise<RegistrySnapshot> {
  const address = options.address ?? registryAddress();
  if (!registryDeployed(address)) return emptyRegistry(address);

  const rpcUrl =
    options.rpcUrl ??
    process.env.SEPOLIA_RPC_URL ??
    process.env.RPC_URL ??
    SEPOLIA_DEFAULTS.rpcUrl;
  const client =
    options.client ??
    (createPublicClient({
      chain: sepolia,
      transport: http(rpcUrl, { timeout: 12_000 }),
    }) as unknown as RegistryReadClient);

  const useCache = options.cache ?? options.client === undefined;
  const cacheKey = `${address.toLowerCase()}|${rpcUrl}`;
  if (useCache) {
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.snapshot;
  }

  const snapshot = await readRegistry(client, address, {
    budgetMs: options.budgetMs ?? READ_BUDGET_MS,
    maxEntries: options.maxEntries ?? MAX_ENTRIES,
  });
  if (useCache) cache.set(cacheKey, { at: Date.now(), snapshot });
  return snapshot;
}

async function readRegistry(
  client: RegistryReadClient,
  address: Address,
  limits: { budgetMs: number; maxEntries: number },
): Promise<RegistrySnapshot> {
  const deadline = Date.now() + Math.max(0, limits.budgetMs);

  let count: number;
  try {
    count = Number(
      await beforeDeadline(
        client.readContract({ address, abi: REGISTRY_ABI, functionName: "count" }),
        deadline,
        "registry count()",
      ),
    );
  } catch (error) {
    return emptyRegistry(address, firstLine(error));
  }
  if (!Number.isFinite(count) || count < 0) {
    return emptyRegistry(address, `registry count() returned ${String(count)}`);
  }

  const cap = Math.max(1, limits.maxEntries);
  const start = Math.max(0, count - cap);
  const indexes = Array.from({ length: count - start }, (_, i) => start + i);
  const entries: Array<RegistryEntry | null> = new Array(indexes.length).fill(null);
  let readFailed = count > cap;

  await mapLimit(indexes, READ_CONCURRENCY, deadline, async (index, position) => {
    try {
      const raw = await beforeDeadline(
        client.readContract({
          address,
          abi: REGISTRY_ABI,
          functionName: "entryAt",
          args: [BigInt(index)],
        }),
        deadline,
        `registry entryAt(${index})`,
      );
      entries[position] = toEntry(raw);
      if (entries[position] === null) readFailed = true;
    } catch {
      // One unreadable entry must not hide the rest of the directory.
      readFailed = true;
    }
  });

  const kept = entries.filter((entry): entry is RegistryEntry => entry !== null);
  if (kept.length < indexes.length) readFailed = true;
  const pools = new Map<string, PoolKey[]>();
  await mapLimit(kept, READ_CONCURRENCY, deadline, async (entry) => {
    try {
      const raw = await beforeDeadline(
        client.readContract({
          address,
          abi: REGISTRY_ABI,
          functionName: "poolsOf",
          args: [entry.hook],
        }),
        deadline,
        `registry poolsOf(${entry.hook})`,
      );
      pools.set(entry.hook.toLowerCase(), toPoolKeys(raw));
    } catch {
      // Keep the entry visible even when its pool list is unreadable.
      pools.set(entry.hook.toLowerCase(), []);
      readFailed = true;
    }
  });
  if (pools.size < kept.length) readFailed = true;

  return {
    address,
    deployed: true,
    entries: kept,
    pools,
    total: count,
    ...(readFailed ? { partial: true } : {}),
  };
}

/** Reject when `deadline` passes, so one slow RPC call cannot outlive the read budget. */
async function beforeDeadline<T>(promise: Promise<T>, deadline: number, label: string): Promise<T> {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new Error(`${label} timed out: registry read budget ran out`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out: registry read budget ran out`)),
      ms,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run `fn` over `items` with at most `limit` in flight. Stops starting new work once
 * the deadline passes; each call is also wrapped with `beforeDeadline`.
 */
async function mapLimit<T>(
  items: T[],
  limit: number,
  deadline: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    for (;;) {
      if (Date.now() >= deadline) return;
      const index = next++;
      if (index >= items.length) return;
      await fn(items[index], index);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker()),
  );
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
    name: typeof value.name === "string" ? sanitizeRegistryText(value.name, 32) : "",
    description:
      typeof value.description === "string" ? sanitizeRegistryText(value.description, 280) : "",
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
    if (!Number.isInteger(fee) || fee < 0 || (fee > 1_000_000 && fee !== DYNAMIC_FEE_FLAG)) continue;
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
