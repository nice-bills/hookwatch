/**
 * Everything the governed scripts read from the environment, and every constant they act on.
 *
 * No client, key or network call happens at import time: `loadConfig()` is pure, and keys are
 * only read by `loadActor()`. That keeps `bun test` offline and keeps a dry run from touching
 * a key it does not need.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress, keccak256, toBytes, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";

/** governed/ (this package). */
export const packageRoot = join(import.meta.dir, "..");

/** The deployment record the scripts write. Override for tests with GOVERNED_RECORD_PATH. */
export function recordPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.GOVERNED_RECORD_PATH ?? join(packageRoot, "deployment.sepolia.json");
}

export const CHAIN_ID = 11155111;
export const CHAIN = sepolia;
export const EXPLORER = "https://sepolia.etherscan.io";
export const DEFAULT_RPC_URL = "https://ethereum-sepolia-rpc.publicnode.com";

/** Hook Radar's live Sepolia deployment: the router the policy calls. */
export const HOOKWATCH_ROUTER: Address = "0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732";

/** The deployed HookRadarPolicy (constructor router above, routineCap 1e18). Override with POLICY_ADDRESS. */
export const DEFAULT_POLICY: Address = "0x222B4428A21f55616589A92c5061D34e3EF7DbCD";

/** BasicAccount timelock: one day, the floor the factory allows. */
export const TIME_LOCK_PERIOD_SEC = 86_400n;

/** Setup tops the account up to this much hwETH from the owner EOA when it is short. */
export const ACCOUNT_HWETH_TARGET = 10n * 10n ** 18n;

/** The token pair the governed account trades. Both are 18-decimal test tokens. */
export const HW_ETH: Address = "0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB";
export const HW_USD: Address = "0xBFF633e3b4e1F0C9bD76F734062AeD0fa677ce8E";
export const TOKEN_DECIMALS = 18;

/** The planted 18%-shortfall hook from the live deployment. A pool with it is never routine-safe. */
export const FLAGGED_HOOK: Address = "0x191339C561F3cd9e05e71C235859467F3d544044";
export const ZERO_HOOK: Address = "0x0000000000000000000000000000000000000000";

/** Canonical Uniswap v4 quoter on Sepolia (the same one the router was deployed with). */
export const DEFAULT_QUOTER: Address = "0x68aFa8b853cAa7a2D40B0F6AEE5C4DbC147C8244";

export type PoolKey = {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
};

/** hwETH -> hwUSD, 0.30%, no hook: the pool the routine agent may use. */
export const NO_HOOK_POOL: PoolKey = {
  currency0: HW_ETH,
  currency1: HW_USD,
  fee: 3000,
  tickSpacing: 60,
  hooks: ZERO_HOOK,
};

/** Same pair, the planted quote-dodging hook: routine swaps must be refused here. */
export const FLAGGED_HOOK_POOL: PoolKey = {
  currency0: HW_ETH,
  currency1: HW_USD,
  fee: 3000,
  tickSpacing: 60,
  hooks: FLAGGED_HOOK,
};

/** PoolId = keccak256(abi.encode(PoolKey)), exactly as v4-core computes it. */
export function computePoolId(key: PoolKey): Hex {
  return keccak256(
    toBytes(
      `0x${[
        key.currency0.slice(2).padStart(64, "0"),
        key.currency1.slice(2).padStart(64, "0"),
        key.fee.toString(16).padStart(64, "0"),
        (key.tickSpacing < 0 ? (1n << 256n) + BigInt(key.tickSpacing) : BigInt(key.tickSpacing))
          .toString(16)
          .padStart(64, "0"),
        key.hooks.slice(2).padStart(64, "0"),
      ].join("")}`,
    ),
  );
}

/**
 * The three actors. Defaults are the wallets the operator documented for this deployment; a
 * key file always wins, and an address env var is only a cross-check for a dry run without keys.
 */
export const DOCUMENTED_ADDRESSES: Record<ActorName, Address> = {
  owner: "0xA9B480C2694aa3F16cd109FCD2C91aCbf3BC689F",
  agent: "0xaD13dAD9C54f392629B25A16b68C784970524459",
  broadcaster: "0xdddbC56D23aC6F95F7360E5484517f7aCA82C819",
};

export type ActorName = "owner" | "agent" | "broadcaster";

export const ACTOR_KEY_ENV: Record<ActorName, string> = {
  owner: "OWNER_KEY_FILE",
  agent: "AGENT_KEY_FILE",
  broadcaster: "BROADCASTER_KEY_FILE",
};

export const ACTOR_ADDRESS_ENV: Record<ActorName, string> = {
  owner: "OWNER_ADDRESS",
  agent: "AGENT_ADDRESS",
  broadcaster: "BROADCASTER_ADDRESS",
};

/** Role names. The agent's role is ours; the other two ship with a BasicAccount. */
export const AGENT_ROLE_NAME = "HOOKRADAR_AGENT";

/** Contract-level ids, all derived, never typed by hand. */
export function roleHash(name: string): Hex {
  return keccak256(toBytes(name));
}

export function operationType(name: string): Hex {
  return keccak256(toBytes(name));
}

/** Operation names double as the schema `operationType` for runtime-registered functions. */
export const OPERATION_NAMES = {
  swapRoutine: "HOOKRADAR_ROUTINE_SWAP",
  swapReviewed: "HOOKRADAR_REVIEWED_SWAP",
  approve: "HOOKRADAR_APPROVE",
} as const;

/** Swap sizes from the demo script. `routineCap` on the policy is 1e18. */
export const ROUTINE_AMOUNT_IN = 100_000_000_000_000_000n; // 0.1 hwETH
export const REVIEWED_AMOUNT_IN = 3_000_000_000_000_000_000n; // 3 hwETH, over the 1e18 cap
export const ATTACKER_TRANSFER = 1_000_000_000_000_000_000n; // 1 hwETH to the attacker

/** Minimum output floors, in basis points of the live quoter's amountOut. */
export const MIN_OUT_BPS = 9_900n;

/** Inner gas the account forwards to the policy (the swap itself), not the outer tx gas. */
export const DEFAULT_INNER_SWAP_GAS = 8_000_000n;
export const DEFAULT_INNER_APPROVE_GAS = 1_000_000n;
export const DEFAULT_INNER_BATCH_GAS = 20_000_000n;

/**
 * Outer gas policy. Sepolia currently burns about ten times the usual gas per operation, so a
 * hard-coded number is wrong in both directions. Every write is estimated with `eth_estimateGas`
 * and sent at twice that estimate, capped at 30M. The deliberately reverted demo transaction is
 * the one exception: it must not be estimated (estimation would catch the revert), so it is sent
 * with a fixed 3M limit.
 */
export const GAS_MULTIPLIER = 2n;
export const GAS_CEILING = 30_000_000n;
export const DEMO_REVERT_GAS = 3_000_000n;

/** Meta-transaction validity window (seconds), and the allowance cap the account grants. */
export const META_TX_TTL_SECONDS = 3_600n;
export const MAX_UINT256 = (1n << 256n) - 1n;

export type Config = {
  rpcUrl: string;
  chain: typeof CHAIN;
  chainId: number;
  explorer: string;
  policy: Address;
  quoter: Address;
  router: Address;
  tokens: { hwETH: Address; hwUSD: Address };
  pools: { noHook: PoolKey; flaggedHook: PoolKey };
  innerSwapGas: bigint;
  innerApproveGas: bigint;
  innerBatchGas: bigint;
  metaTxTtl: bigint;
  agentRole: Hex;
  selectors: {
    swapRoutine: Hex;
    swapReviewed: Hex;
    approve: Hex;
    erc20Transfer: Hex;
  };
  operationTypes: { swapRoutine: Hex; swapReviewed: Hex; approve: Hex; erc20Transfer: Hex };
  /** Whether `--dry-run` / `--dry` was passed. */
  dryRun: boolean;
  recordFile: string;
};

const ERC20_TRANSFER_SIGNATURE = "transfer(address,uint256)";

export function loadConfig(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Config {
  const policy = env.POLICY_ADDRESS ?? DEFAULT_POLICY;
  if (!/^0x[0-9a-fA-F]{40}$/.test(policy)) {
    throw new Error(`POLICY_ADDRESS is not a 20-byte address: ${policy}`);
  }
  const quoter = (env.QUOTER_ADDRESS as Address | undefined) ?? DEFAULT_QUOTER;
  const router = (env.HOOKWATCH_ROUTER as Address | undefined) ?? HOOKWATCH_ROUTER;
  const innerSwapGas = env.INNER_SWAP_GAS ? BigInt(env.INNER_SWAP_GAS) : DEFAULT_INNER_SWAP_GAS;
  const innerApproveGas = env.INNER_APPROVE_GAS ? BigInt(env.INNER_APPROVE_GAS) : DEFAULT_INNER_APPROVE_GAS;
  const innerBatchGas = env.INNER_BATCH_GAS ? BigInt(env.INNER_BATCH_GAS) : DEFAULT_INNER_BATCH_GAS;

  return {
    rpcUrl: env.SEPOLIA_RPC_URL ?? DEFAULT_RPC_URL,
    chain: CHAIN,
    chainId: CHAIN_ID,
    explorer: EXPLORER,
    policy: getAddress(policy),
    quoter: getAddress(quoter),
    router: getAddress(router),
    tokens: { hwETH: HW_ETH, hwUSD: HW_USD },
    pools: { noHook: NO_HOOK_POOL, flaggedHook: FLAGGED_HOOK_POOL },
    innerSwapGas,
    innerApproveGas,
    innerBatchGas,
    metaTxTtl: META_TX_TTL_SECONDS,
    agentRole: roleHash(AGENT_ROLE_NAME),
    selectors: {
      swapRoutine: toSelector("swapRoutine((address,address,uint24,int24,address),bool,uint128,uint256)"),
      swapReviewed: toSelector("swapReviewed((address,address,uint24,int24,address),bool,uint128,uint256)"),
      approve: toSelector("approve(address,uint256)"),
      erc20Transfer: toSelector(ERC20_TRANSFER_SIGNATURE),
    },
    operationTypes: {
      swapRoutine: operationType(OPERATION_NAMES.swapRoutine),
      swapReviewed: operationType(OPERATION_NAMES.swapReviewed),
      approve: operationType(OPERATION_NAMES.approve),
      erc20Transfer: operationType("ERC20_TRANSFER"),
    },
    dryRun: argv.includes("--dry-run") || argv.includes("--dry"),
    recordFile: recordPath(env),
  };
}

/** bytes4(keccak256(signature)), without pulling viem's hashing helpers into every module. */
export function toSelector(signature: string): Hex {
  return `0x${keccak256(toBytes(signature)).slice(2, 10)}`;
}

export function etherscanTx(hash: Hex): string {
  return `${EXPLORER}/tx/${hash}`;
}

export function etherscanAddress(address: Address): string {
  return `${EXPLORER}/address/${address}`;
}



export type Actor = {
  name: ActorName;
  address: Address;
  /** Undefined in a dry run without key files. */
  privateKey?: Hex;
  /** True when the key was read from the key file (the only source that can sign). */
  fromKeyFile: boolean;
};

/**
 * Read one actor's signing key from its key-file path.
 *
 * The key never leaves this function as text: it is returned to build a viem account, and the
 * scripts only ever print the address. A dry run may run without a key file, in which case the
 * documented/overridden address is used and `privateKey` stays undefined.
 */
export function loadActor(name: ActorName, env: NodeJS.ProcessEnv = process.env, dryRun = false): Actor {
  const keyEnv = ACTOR_KEY_ENV[name];
  const keyPath = env[keyEnv];
  const expected = env[ACTOR_ADDRESS_ENV[name]] as Address | undefined;

  if (keyPath) {
    const raw = readFileSync(keyPath, "utf8").trim();
    const privateKey = (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
    if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
      throw new Error(`${keyEnv} (${keyPath}) does not contain a 32-byte hex private key`);
    }
    const address = getAddress(privateKeyToAccount(privateKey).address);
    if (expected && getAddress(expected) !== address) {
      throw new Error(`${ACTOR_ADDRESS_ENV[name]} says ${expected} but ${keyEnv} holds the key for ${address}`);
    }
    return { name, address, privateKey, fromKeyFile: true };
  }

  if (!dryRun) {
    throw new Error(
      `${keyEnv} is not set. Every actor is a key file so no key is ever pasted into a shell history: ` +
        `export ${keyEnv}=/path/to/${name}.key`,
    );
  }

  const address = getAddress(expected ?? DOCUMENTED_ADDRESSES[name]);
  return { name, address, fromKeyFile: false };
}
