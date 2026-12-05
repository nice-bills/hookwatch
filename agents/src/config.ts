import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress, type Address, type Hex } from "viem";
import { computePoolId } from "./abi";
import type { Deployment, HookInfo, Pool, PoolKey, TokenInfo } from "./types";

/** agents/ (this package). */
export const packageRoot = join(import.meta.dir, "..");
/** Repository root of the worktree that contains agents/. */
export const repoRoot = join(packageRoot, "..");

export const DEFAULT_DEPLOYMENT_PATH = join(repoRoot, "deployments/11155111.json");
export const FIXTURE_PATH = join(packageRoot, "fixtures/deployments.example.json");

export type ChainConfig = {
  chainId: number;
  publicRpc?: string;
  uniswap: {
    poolManager: Address;
    v4Quoter: Address;
    tradingApi: string;
    [key: string]: unknown;
  };
  ens: {
    universalResolver?: Address;
    lookup?: Record<string, string>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

export function loadChainConfig(path = join(repoRoot, "config/sepolia.json")): ChainConfig {
  const raw = JSON.parse(readFileSync(path, "utf8")) as ChainConfig;
  if (!raw?.uniswap?.v4Quoter) throw new Error(`${path}: missing uniswap.v4Quoter`);
  if (!raw?.uniswap?.tradingApi) throw new Error(`${path}: missing uniswap.tradingApi`);
  return raw;
}

export type LoadDeploymentOptions = {
  /** Use fixtures/deployments.example.json even if a real deployment exists. */
  preferFixture?: boolean;
  deploymentPath?: string;
  fixturePath?: string;
  sourceLabel?: string;
};

/**
 * Loads `deployments/11155111.json`, or the example fixture while the deploy lane has
 * not written one yet. Both are normalised to the same shape.
 */
export function loadDeployment(opts: LoadDeploymentOptions = {}): Deployment {
  const deploymentPath = opts.deploymentPath ?? process.env.HOOKWATCH_DEPLOYMENT ?? DEFAULT_DEPLOYMENT_PATH;
  const fixturePath = opts.fixturePath ?? FIXTURE_PATH;
  const useFixture = opts.preferFixture || !existsSync(deploymentPath);
  const path = useFixture ? fixturePath : deploymentPath;
  if (!existsSync(path)) {
    throw new Error(
      `No deployment at ${deploymentPath} and no fixture at ${fixturePath}. Run the deploy lane, or use --dry.`,
    );
  }
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  return normalizeDeployment(raw, opts.sourceLabel ?? (useFixture ? `fixture:${path}` : path));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asBigInt(value: unknown, field: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && value.trim() !== "") {
    try {
      return BigInt(value);
    } catch {
      // fall through
    }
  }
  throw new Error(`${field}: expected an integer, got ${JSON.stringify(value)}`);
}

function optionalBigInt(value: unknown, field: string): bigint | undefined {
  return value === undefined || value === null ? undefined : asBigInt(value, field);
}

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function normalizeTokens(raw: unknown): Record<string, TokenInfo> {
  const tokens: Record<string, TokenInfo> = {};
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const rec = asRecord(entry);
      if (!rec) throw new Error("tokens[]: expected objects with address/symbol/decimals");
      const address = getAddress(String(rec.address));
      const symbol = String(rec.symbol ?? address.slice(0, 8));
      tokens[symbol] = { address, symbol, decimals: optionalNumber(rec.decimals) ?? 18 };
    }
    return tokens;
  }
  const rec = asRecord(raw);
  if (!rec) throw new Error("deployment.tokens must be an object or an array");
  for (const [key, value] of Object.entries(rec)) {
    if (typeof value === "string") {
      tokens[key] = { address: getAddress(value), symbol: key, decimals: 18 };
      continue;
    }
    const token = asRecord(value);
    if (!token) throw new Error(`tokens.${key}: expected an address or an object`);
    const address = getAddress(String(token.address));
    tokens[key] = {
      address,
      symbol: String(token.symbol ?? key),
      decimals: optionalNumber(token.decimals) ?? 18,
    };
  }
  return tokens;
}

function normalizeHooks(raw: unknown, ensLookup: Record<string, string>): HookInfo[] {
  const hooks: HookInfo[] = [];
  const add = (hook: HookInfo) => {
    const existing = hooks.find((h) => h.address.toLowerCase() === hook.address.toLowerCase());
    if (existing) {
      existing.label ??= hook.label;
      existing.ensName ??= hook.ensName;
      existing.ensStatus ??= hook.ensStatus;
    } else {
      hooks.push(hook);
    }
  };

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === "string") {
        add({ address: getAddress(entry) });
        continue;
      }
      const rec = asRecord(entry);
      if (!rec) throw new Error("hooks[]: expected addresses or objects");
      add({
        address: getAddress(String(rec.address ?? rec.addr)),
        label: rec.label === undefined ? undefined : String(rec.label),
        ensName: rec.ensName === undefined ? undefined : String(rec.ensName),
        ensStatus: rec.ensStatus === undefined ? undefined : String(rec.ensStatus),
      });
    }
  } else {
    const rec = asRecord(raw);
    if (!rec) throw new Error("deployment.hooks must be an object or an array");
    for (const [key, value] of Object.entries(rec)) {
      if (typeof value === "string") {
        add({ address: getAddress(value), label: key });
        continue;
      }
      const hook = asRecord(value);
      if (!hook) throw new Error(`hooks.${key}: expected an address or an object`);
      add({
        address: getAddress(String(hook.address)),
        label: String(hook.label ?? key),
        ensName: hook.ensName === undefined ? undefined : String(hook.ensName),
        ensStatus: hook.ensStatus === undefined ? undefined : String(hook.ensStatus),
      });
    }
  }

  for (const [address, name] of Object.entries(ensLookup)) {
    try {
      const hook = hooks.find((h) => h.address.toLowerCase() === address.toLowerCase());
      if (hook) hook.ensName ??= name;
      else add({ address: getAddress(address), ensName: name });
    } catch {
      // ignore malformed optional ENS config
    }
  }
  return hooks;
}

const POOL_LABELS: Record<string, string> = {
  noHook: "hwUSD/hwETH 0.30% (no hook)",
  disclosedFee: "hwUSD/hwETH 0.30% + disclosed-fee hook",
  quoteDodging: "hwUSD/hwETH 0.30% + planted quote-dodging hook",
};

function normalizePools(raw: unknown): Pool[] {
  // The deploy script writes pools as an object keyed by name; the fixture uses an array.
  const keyed = asRecord(raw);
  if (keyed) {
    raw = Object.entries(keyed).map(([name, value]) => {
      const pool = asRecord(value) ?? {};
      return { label: POOL_LABELS[name] ?? name, ...pool };
    });
  }
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("deployment.pools must be a non-empty array or object");
  return raw.map((entry, index) => {
    const pool = asRecord(entry);
    if (!pool) throw new Error(`pools[${index}]: expected an object`);
    // Deploy lane may nest the PoolKey under `key`/`poolKey`; both shapes are accepted.
    const keySource = asRecord(pool.key) ?? asRecord(pool.poolKey) ?? pool;
    const key: PoolKey = {
      currency0: getAddress(String(keySource.currency0)),
      currency1: getAddress(String(keySource.currency1)),
      fee: Number(keySource.fee),
      tickSpacing: Number(keySource.tickSpacing),
      hooks: getAddress(String(keySource.hooks ?? "0x0000000000000000000000000000000000000000")),
    };
    if (!Number.isFinite(key.fee) || !Number.isFinite(key.tickSpacing)) {
      throw new Error(`pools[${index}]: fee and tickSpacing must be numbers`);
    }
    const poolId = pool.poolId ? (String(pool.poolId) as Hex) : computePoolId(key);
    if (!/^0x[0-9a-fA-F]{64}$/.test(poolId)) throw new Error(`pools[${index}]: invalid poolId ${poolId}`);
    const label = String(pool.label ?? pool.name ?? `pool-${index}`);
    return {
      ...key,
      poolId,
      label,
      quoteOutPer1e18: optionalBigInt(pool.quoteOutPer1e18, `pools[${index}].quoteOutPer1e18`),
      settlementBps: optionalNumber(pool.settlementBps),
      zeroForOne: typeof pool.zeroForOne === "boolean" ? pool.zeroForOne : undefined,
    };
  });
}

/** Accepts the deploy lane's JSON and the example fixture, returning one shape. */
export function normalizeDeployment(raw: unknown, source: string): Deployment {
  const rec = asRecord(raw);
  if (!rec) throw new Error(`${source}: deployment JSON must be an object`);
  const ens = asRecord(rec.ens);
  const ensLookup: Record<string, string> = {};
  const lookup = asRecord(ens?.lookup);
  if (lookup) {
    for (const [address, name] of Object.entries(lookup)) {
      if (typeof name === "string") ensLookup[address] = name;
    }
  }
  const tokens = normalizeTokens(rec.tokens);
  if (Object.keys(tokens).length < 2) throw new Error(`${source}: expected at least two tokens`);
  const hookWatch = getAddress(String(rec.hookWatch));
  return {
    chainId: Number(rec.chainId ?? 11155111),
    tokens,
    hookWatch,
    hooks: normalizeHooks(rec.hooks, ensLookup),
    pools: normalizePools(rec.pools),
    source,
  };
}

export function tokenBySymbolOrAddress(deployment: Deployment, symbolOrAddress: string): TokenInfo {
  const direct = Object.values(deployment.tokens).find(
    (t) => t.symbol.toLowerCase() === symbolOrAddress.toLowerCase(),
  );
  if (direct) return direct;
  const byAddress = Object.values(deployment.tokens).find(
    (t) => t.address.toLowerCase() === symbolOrAddress.toLowerCase(),
  );
  if (byAddress) return byAddress;
  throw new Error(`Unknown token ${symbolOrAddress}; known: ${Object.keys(deployment.tokens).join(", ")}`);
}

/** The deployment's default pair: first two tokens in JSON order. */
export function defaultPair(deployment: Deployment): [TokenInfo, TokenInfo] {
  const tokens = Object.values(deployment.tokens);
  return [tokens[0], tokens[1]];
}

export function hookInfo(deployment: Deployment, hook: Address): HookInfo | undefined {
  return deployment.hooks.find((h) => h.address.toLowerCase() === hook.toLowerCase());
}
