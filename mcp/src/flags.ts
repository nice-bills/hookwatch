/**
 * Uniswap v4 hook permission flags.
 *
 * A hook encodes what it is allowed to do in the low 14 bits of its own address.
 * `IPoolManager` checks those bits before it calls the hook, so they are a public,
 * trustless description of the hook's powers: no source code needed.
 */

export type HookFlag = {
  /** The v4 constant name, e.g. `beforeSwapReturnsDelta`. */
  name: string;
  /** Bit position in the hook address (0..13). */
  bit: number;
  /** Plain-words version of what the flag lets the hook do. */
  capability: string;
};

/** All 14 v4 permission flags, highest bit first, as `IPoolManager` defines them. */
export const HOOK_FLAGS_ALL: readonly HookFlag[] = [
  { bit: 13, name: "beforeInitialize", capability: "can block pool initialization" },
  { bit: 12, name: "afterInitialize", capability: "runs code after a pool is initialized" },
  { bit: 11, name: "beforeAddLiquidity", capability: "can block or reprice liquidity adds" },
  { bit: 10, name: "afterAddLiquidity", capability: "runs code after liquidity is added" },
  { bit: 9, name: "beforeRemoveLiquidity", capability: "can block or reprice liquidity removals" },
  { bit: 8, name: "afterRemoveLiquidity", capability: "runs code after liquidity is removed" },
  { bit: 7, name: "beforeSwap", capability: "can change the fee or price on a swap" },
  { bit: 6, name: "afterSwap", capability: "runs code after every swap" },
  { bit: 5, name: "beforeDonate", capability: "can block donations" },
  { bit: 4, name: "afterDonate", capability: "runs code after donations" },
  { bit: 3, name: "beforeSwapReturnsDelta", capability: "can change swap amounts" },
  { bit: 2, name: "afterSwapReturnsDelta", capability: "can change swap amounts" },
  { bit: 1, name: "afterAddLiquidityReturnsDelta", capability: "can change what a liquidity add costs" },
  { bit: 0, name: "afterRemoveLiquidityReturnsDelta", capability: "can change what a liquidity removal pays" },
] as const;

/** The bit values used by the rest of the server. */
export const HOOK_FLAGS = {
  beforeSwap: 1 << 7,
  afterSwap: 1 << 6,
  beforeSwapReturnsDelta: 1 << 3,
  afterSwapReturnsDelta: 1 << 2,
} as const;

/** The low 14 bits of a hook address, or 0 for an address that cannot be parsed. */
export function hookFlagBits(hook: string): number {
  try {
    return Number(BigInt(hook) & 0x3fffn);
  } catch {
    return 0;
  }
}

export type DecodedHookFlag = HookFlag & { enabled: boolean };

/** All 14 flags with whether this hook has each one set. */
export function decodeHookFlags(hook: string): DecodedHookFlag[] {
  const bits = hookFlagBits(hook);
  return HOOK_FLAGS_ALL.map((flag) => ({
    ...flag,
    enabled: (bits & (1 << flag.bit)) !== 0,
  }));
}

/** The names of the flags this hook sets, highest bit first. */
export function hookPermissionFlags(hook: string): string[] {
  return decodeHookFlags(hook)
    .filter((flag) => flag.enabled)
    .map((flag) => flag.name);
}

/** What this hook's address lets it do, in plain words, one entry per distinct power. */
export function hookCapabilities(hook: string): string[] {
  const out: string[] = [];
  for (const flag of decodeHookFlags(hook)) {
    if (flag.enabled && !out.includes(flag.capability)) out.push(flag.capability);
  }
  return out;
}

/** True when the hook's address lets it return deltas (take a cut directly) on a swap. */
export function canChangeSwapAmounts(hook: string): boolean {
  const bits = hookFlagBits(hook);
  return (bits & (HOOK_FLAGS.beforeSwapReturnsDelta | HOOK_FLAGS.afterSwapReturnsDelta)) !== 0;
}
