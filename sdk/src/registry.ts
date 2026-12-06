import {
  encodeFunctionData,
  getAddress,
  isAddress,
  type Abi,
  type Address,
  type PublicClient,
} from "viem";
import { poolKeyComponents, computePoolId } from "./abi.js";
import { checkHook, createRpcClient } from "./check.js";
import { defaultHookRegistry, defaultRpcUrl } from "./defaults.js";
import { hookEnsName } from "./ens.js";
import type {
  GetHookEntryOptions,
  HookCheck,
  HookRegistryEntry,
  ListHooksOptions,
  ListedHook,
  PoolKey,
  RegisterHookCalldata,
  RegisterHookInput,
} from "./types.js";

/** HookRegistry limits, as the contract enforces them. */
export const MAX_POOLS = 16;
export const MAX_NAME_BYTES = 32;
export const MAX_DESCRIPTION_BYTES = 280;

const entryComponents = [
  { name: "hook", type: "address" },
  { name: "registrant", type: "address" },
  { name: "registeredAt", type: "uint64" },
  { name: "name", type: "string" },
  { name: "description", type: "string" },
] as const;

/**
 * ABI of `contracts/src/registry/HookRegistry.sol` (deployed and verified on
 * Sepolia at `SEPOLIA_DEFAULTS.hookRegistry`). Copied from
 * `out-registry/HookRegistry.sol/HookRegistry.json`; no bytecode.
 */
export const hookRegistryAbi = [
  {
    type: "function",
    name: "MAX_DESCRIPTION_BYTES",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "MAX_NAME_BYTES",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "MAX_POOLS",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "addPools",
    stateMutability: "nonpayable",
    inputs: [
      { name: "hook", type: "address" },
      { name: "pools", type: "tuple[]", components: poolKeyComponents },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "count",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "entryAt",
    stateMutability: "view",
    inputs: [{ name: "index", type: "uint256" }],
    outputs: [{ name: "", type: "tuple", components: entryComponents }],
  },
  {
    type: "function",
    name: "entryOf",
    stateMutability: "view",
    inputs: [{ name: "hook", type: "address" }],
    outputs: [
      { name: "entry", type: "tuple", components: entryComponents },
      { name: "exists", type: "bool" },
    ],
  },
  {
    type: "function",
    name: "manager",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "poolsOf",
    stateMutability: "view",
    inputs: [{ name: "hook", type: "address" }],
    outputs: [{ name: "", type: "tuple[]", components: poolKeyComponents }],
  },
  {
    type: "function",
    name: "register",
    stateMutability: "nonpayable",
    inputs: [
      { name: "hook", type: "address" },
      { name: "name", type: "string" },
      { name: "description", type: "string" },
      { name: "pools", type: "tuple[]", components: poolKeyComponents },
    ],
    outputs: [{ name: "id", type: "uint256" }],
  },
  {
    type: "event",
    name: "HookRegistered",
    inputs: [
      { name: "hook", type: "address", indexed: true },
      { name: "registrant", type: "address", indexed: true },
      { name: "id", type: "uint256", indexed: true },
      { name: "name", type: "string", indexed: false },
    ],
  },
  {
    type: "event",
    name: "PoolAdded",
    inputs: [
      { name: "hook", type: "address", indexed: true },
      { name: "poolId", type: "bytes32", indexed: true },
    ],
  },
  { type: "error", name: "ManagerZeroAddress", inputs: [] },
  {
    type: "error",
    name: "HookHasNoCode",
    inputs: [{ name: "hook", type: "address" }],
  },
  {
    type: "error",
    name: "AlreadyRegistered",
    inputs: [{ name: "hook", type: "address" }],
  },
  { type: "error", name: "EmptyName", inputs: [] },
  {
    type: "error",
    name: "NameTooLong",
    inputs: [{ name: "length", type: "uint256" }],
  },
  {
    type: "error",
    name: "DescriptionTooLong",
    inputs: [{ name: "length", type: "uint256" }],
  },
  {
    type: "error",
    name: "NotRegistered",
    inputs: [{ name: "hook", type: "address" }],
  },
  {
    type: "error",
    name: "NotRegistrant",
    inputs: [
      { name: "hook", type: "address" },
      { name: "caller", type: "address" },
    ],
  },
  {
    type: "error",
    name: "HookMismatch",
    inputs: [
      { name: "hook", type: "address" },
      { name: "poolHook", type: "address" },
    ],
  },
  {
    type: "error",
    name: "PoolNotInitialized",
    inputs: [{ name: "poolId", type: "bytes32" }],
  },
  {
    type: "error",
    name: "DuplicatePool",
    inputs: [
      { name: "hook", type: "address" },
      { name: "poolId", type: "bytes32" },
    ],
  },
  {
    type: "error",
    name: "TooManyPools",
    inputs: [
      { name: "hook", type: "address" },
      { name: "total", type: "uint256" },
    ],
  },
  {
    type: "error",
    name: "InvalidIndex",
    inputs: [{ name: "index", type: "uint256" }],
  },
] as const satisfies Abi;

/** A local validation failure. `code` is the matching contract error name. */
export class RegistryValidationError extends Error {
  constructor(
    readonly code:
      | "InvalidAddress"
      | "HookHasNoCode"
      | "EmptyName"
      | "NameTooLong"
      | "DescriptionTooLong"
      | "TooManyPools"
      | "HookMismatch"
      | "DuplicatePool"
      | "InvalidPoolKey",
    message: string,
  ) {
    super(message);
    this.name = "RegistryValidationError";
  }
}

const INT24_MIN = -8_388_608;
const INT24_MAX = 8_388_607;
const MAX_FEE = 1_000_000; // 100% in v4's hundredths-of-a-bip units

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function toAddress(value: unknown, field: string): Address {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) {
    throw new RegistryValidationError("InvalidAddress", `invalid ${field} address: ${String(value)}`);
  }
  return getAddress(value);
}

function validatePool(pool: PoolKey, hook: Address): PoolKey {
  const currency0 = toAddress(pool.currency0, "pool.currency0");
  const currency1 = toAddress(pool.currency1, "pool.currency1");
  const poolHook = toAddress(pool.hooks, "pool.hooks");
  if (poolHook !== hook) {
    throw new RegistryValidationError(
      "HookMismatch",
      `HookRegistry.HookMismatch: pool hook ${poolHook} is not the listed hook ${hook}`,
    );
  }
  const fee = Number(pool.fee);
  if (!Number.isInteger(fee) || fee < 0 || fee > MAX_FEE) {
    throw new RegistryValidationError(
      "InvalidPoolKey",
      `invalid pool fee: ${String(pool.fee)} (0..${MAX_FEE})`,
    );
  }
  const tickSpacing = Number(pool.tickSpacing);
  if (!Number.isInteger(tickSpacing) || tickSpacing < INT24_MIN || tickSpacing > INT24_MAX || tickSpacing === 0) {
    throw new RegistryValidationError(
      "InvalidPoolKey",
      `invalid pool tickSpacing: ${String(pool.tickSpacing)} (nonzero int24)`,
    );
  }
  const low0 = currency0.toLowerCase();
  const low1 = currency1.toLowerCase();
  if (low0 === low1) {
    throw new RegistryValidationError("InvalidPoolKey", "pool currencies must differ");
  }
  if (!(low0 < low1)) {
    throw new RegistryValidationError(
      "InvalidPoolKey",
      `pool currencies must be sorted: currency0 ${currency0} < currency1 ${currency1}`,
    );
  }
  return { currency0, currency1, fee, tickSpacing, hooks: poolHook };
}

/**
 * Check a registration exactly as far as it can be checked without a chain:
 * name 1..32 bytes, description <= 280 bytes, at most 16 pools, every pool owned
 * by `hook`, no duplicate pool, and sane v4 pool key fields. Returns normalised
 * (checksummed) values. The contract additionally requires the hook to have code,
 * the hook to be unlisted, and every pool to be initialized in the PoolManager;
 * those need a live read, so they are left to the contract.
 */
export function validateRegistration(input: RegisterHookInput): {
  hook: Address;
  name: string;
  description: string;
  pools: PoolKey[];
} {
  const hook = toAddress(input.hook, "hook");
  if (hook === "0x0000000000000000000000000000000000000000") {
    throw new RegistryValidationError(
      "HookHasNoCode",
      `HookRegistry.HookHasNoCode: ${hook} has no code`,
    );
  }

  const name = typeof input.name === "string" ? input.name : "";
  const nameLength = byteLength(name);
  if (nameLength === 0) {
    throw new RegistryValidationError("EmptyName", "HookRegistry.EmptyName: name is empty");
  }
  if (nameLength > MAX_NAME_BYTES) {
    throw new RegistryValidationError(
      "NameTooLong",
      `HookRegistry.NameTooLong: name is ${nameLength} bytes, max ${MAX_NAME_BYTES}`,
    );
  }

  const description = typeof input.description === "string" ? input.description : "";
  const descriptionLength = byteLength(description);
  if (descriptionLength > MAX_DESCRIPTION_BYTES) {
    throw new RegistryValidationError(
      "DescriptionTooLong",
      `HookRegistry.DescriptionTooLong: description is ${descriptionLength} bytes, max ${MAX_DESCRIPTION_BYTES}`,
    );
  }

  const keys = input.pools ?? [];
  if (keys.length > MAX_POOLS) {
    throw new RegistryValidationError(
      "TooManyPools",
      `HookRegistry.TooManyPools: ${keys.length} pools, max ${MAX_POOLS}`,
    );
  }

  const pools: PoolKey[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const pool = validatePool(key, hook);
    const poolId = computePoolId(pool).toLowerCase();
    if (seen.has(poolId)) {
      throw new RegistryValidationError(
        "DuplicatePool",
        `HookRegistry.DuplicatePool: ${poolId} is listed twice`,
      );
    }
    seen.add(poolId);
    pools.push(pool);
  }

  return { hook, name, description, pools };
}

/**
 * Build the unsigned `register(hook, name, description, pools)` transaction for an
 * agent or wallet to sign. Never signs, never sends. Throws
 * `RegistryValidationError` when the input would fail the contract's own checks
 * that can be made offline.
 */
export function registerHookCalldata(input: RegisterHookInput): RegisterHookCalldata {
  const { hook, name, description, pools } = validateRegistration(input);
  const to = input.registry ? toAddress(input.registry, "registry") : defaultHookRegistry();
  const data = encodeFunctionData({
    abi: hookRegistryAbi,
    functionName: "register",
    args: [hook, name, description, pools],
  });
  return { to, data };
}

function toEntry(raw: {
  hook: Address;
  registrant: Address;
  registeredAt: bigint | number;
  name: string;
  description: string;
}): HookRegistryEntry {
  return {
    hook: getAddress(raw.hook),
    registrant: getAddress(raw.registrant),
    registeredAt: Number(raw.registeredAt),
    name: raw.name,
    description: raw.description,
  };
}

function toPoolKeys(raw: readonly PoolKey[]): PoolKey[] {
  return raw.map((pool) => ({
    currency0: getAddress(pool.currency0),
    currency1: getAddress(pool.currency1),
    fee: Number(pool.fee),
    tickSpacing: Number(pool.tickSpacing),
    hooks: getAddress(pool.hooks),
  }));
}

async function readPools(
  client: PublicClient,
  registry: Address,
  hook: Address,
): Promise<PoolKey[]> {
  const raw = (await client.readContract({
    address: registry,
    abi: hookRegistryAbi,
    functionName: "poolsOf",
    args: [hook],
  })) as unknown as readonly PoolKey[];
  return toPoolKeys(raw);
}

async function readCheck(
  hook: Address,
  opts: ListHooksOptions,
  client: PublicClient,
  warn: (message: string) => void,
): Promise<HookCheck | null> {
  if (!opts.checkStatus) return null;
  try {
    if (opts.check) return await opts.check(hook);
    return await checkHook(hook, {
      publicClient: client,
      hookWatch: opts.hookWatch,
      ensRpcUrl: opts.ensRpcUrl,
      namespace: opts.namespace,
      universalResolver: opts.universalResolver,
      noEns: opts.noEns,
      warn,
    });
  } catch (error) {
    const detail = (error as Error)?.message?.split("\n")[0] ?? String(error);
    warn(`[hookwatch] status check failed for ${hook}: ${detail}`);
    return null;
  }
}

/**
 * Read the whole directory: `count()`, then `entryAt(i)` and `poolsOf(hook)` for
 * every entry, in registration order. With `checkStatus`, each entry also gets a
 * HookWatch verdict (a failed check leaves `check` null and warns; it never drops
 * the row).
 */
export async function listHooks(opts: ListHooksOptions = {}): Promise<ListedHook[]> {
  const client = opts.publicClient ?? createRpcClient(opts.rpcUrl ?? defaultRpcUrl());
  const registry = opts.registry ?? defaultHookRegistry();
  const warn = opts.warn ?? ((message: string) => console.warn(message));

  const count = Number(
    await client.readContract({
      address: registry,
      abi: hookRegistryAbi,
      functionName: "count",
    }),
  );

  const rows: ListedHook[] = [];
  for (let index = 0; index < count; index++) {
    const raw = (await client.readContract({
      address: registry,
      abi: hookRegistryAbi,
      functionName: "entryAt",
      args: [BigInt(index)],
    })) as unknown as Parameters<typeof toEntry>[0];
    const entry = toEntry(raw);
    rows.push({
      ...entry,
      pools: await readPools(client, registry, entry.hook),
      ensName: hookEnsName(entry.hook, opts.namespace),
      check: await readCheck(entry.hook, opts, client, warn),
    });
  }
  return rows;
}

/** One registry entry by hook address, or null when the hook is not listed. */
export async function getHookEntry(
  hook: string,
  opts: GetHookEntryOptions = {},
): Promise<ListedHook | null> {
  const target = toAddress(hook, "hook");
  const client = opts.publicClient ?? createRpcClient(opts.rpcUrl ?? defaultRpcUrl());
  const registry = opts.registry ?? defaultHookRegistry();
  const warn = opts.warn ?? ((message: string) => console.warn(message));

  const [rawEntry, exists] = (await client.readContract({
    address: registry,
    abi: hookRegistryAbi,
    functionName: "entryOf",
    args: [target],
  })) as unknown as [Parameters<typeof toEntry>[0], boolean];
  if (!exists) return null;

  const entry = toEntry(rawEntry);
  return {
    ...entry,
    pools: await readPools(client, registry, entry.hook),
    ensName: hookEnsName(entry.hook, opts.namespace),
    check: await readCheck(entry.hook, opts, client, warn),
  };
}
