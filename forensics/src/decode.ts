/**
 * Pure decoding / arithmetic helpers for the forensics lane.
 *
 * Everything in this file is side-effect free and covered by `bun test`.
 * The important conventions, verified against real Base receipts:
 *
 * Uniswap v4 `Swap` event amounts are the *caller's* balance deltas:
 *   positive = the caller received that currency from the pool
 *   negative = the caller paid that currency into the pool
 * So amount0 > 0 and amount1 < 0 means the caller received currency0 and
 * paid currency1 => zeroForOne = false. (Verified against Base mainnet
 * receipt 0xe4bdc8...: the caller paid 10,000,000 USDC, received 1,235,990
 * of the other token, emitted as amount0 = -10,000,000, amount1 = +1,235,990.
 * The same convention is asserted by v4-core's PoolManager swap tests.)
 */

import {
  decodeEventLog,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  keccak256,
  parseAbiParameters,
  type Address,
  type Hex,
} from "viem";
import { erc20Abi, poolManagerAbi, wethAbi } from "./abi";

export type Verdict = "clean" | "shortfall" | "unknown";

export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

export interface SwapEventArgs {
  id: Hex;
  sender: Address;
  amount0: bigint;
  amount1: bigint;
  sqrtPriceX96: bigint;
  liquidity: bigint;
  tick: number;
  fee: number;
}

export interface InitializeEventArgs {
  id: Hex;
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
  sqrtPriceX96: bigint;
  tick: number;
}

export interface TransferEventArgs {
  token: Address;
  from: Address;
  to: Address;
  value: bigint;
}

export interface RawLog {
  address?: Address;
  topics: readonly Hex[];
  data: Hex;
  logIndex?: number | null;
  transactionHash?: Hex;
  blockNumber?: bigint | null;
}

export const SWAP_TOPIC = encodeEventTopics({
  abi: poolManagerAbi,
  eventName: "Swap",
})[0] as Hex;

export const INITIALIZE_TOPIC = encodeEventTopics({
  abi: poolManagerAbi,
  eventName: "Initialize",
})[0] as Hex;

export const TRANSFER_TOPIC = encodeEventTopics({
  abi: erc20Abi,
  eventName: "Transfer",
})[0] as Hex;

/** WETH9 withdraw: `Withdrawal(address indexed src, uint256 wad)`. */
export const WITHDRAWAL_TOPIC = encodeEventTopics({
  abi: wethAbi,
  eventName: "Withdrawal",
})[0] as Hex;

/** keccak256(abi.encode(poolKey)) — the v4 PoolId. */
export function computePoolId(key: PoolKey): Hex {
  return keccak256(
    encodeAbiParameters(
      parseAbiParameters("address, address, uint24, int24, address"),
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
}

export function decodeSwapLog(log: RawLog): SwapEventArgs | null {
  if (log.topics[0]?.toLowerCase() !== SWAP_TOPIC.toLowerCase()) return null;
  try {
    const decoded = decodeEventLog({
      abi: poolManagerAbi,
      eventName: "Swap",
      topics: log.topics as [Hex, ...Hex[]],
      data: log.data,
    });
    const a = decoded.args as unknown as SwapEventArgs;
    return {
      id: a.id,
      sender: a.sender,
      amount0: a.amount0,
      amount1: a.amount1,
      sqrtPriceX96: a.sqrtPriceX96,
      liquidity: a.liquidity,
      tick: a.tick,
      fee: a.fee,
    };
  } catch {
    return null;
  }
}

export function decodeInitializeLog(log: RawLog): InitializeEventArgs | null {
  if (log.topics[0]?.toLowerCase() !== INITIALIZE_TOPIC.toLowerCase()) {
    return null;
  }
  try {
    const decoded = decodeEventLog({
      abi: poolManagerAbi,
      eventName: "Initialize",
      topics: log.topics as [Hex, ...Hex[]],
      data: log.data,
    });
    const a = decoded.args as unknown as InitializeEventArgs;
    return {
      id: a.id,
      currency0: a.currency0,
      currency1: a.currency1,
      fee: a.fee,
      tickSpacing: a.tickSpacing,
      hooks: a.hooks,
      sqrtPriceX96: a.sqrtPriceX96,
      tick: a.tick,
    };
  } catch {
    return null;
  }
}

export function decodeTransferLog(log: RawLog): TransferEventArgs | null {
  if (log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC.toLowerCase()) return null;
  if (!log.address) return null;
  try {
    const decoded = decodeEventLog({
      abi: erc20Abi,
      eventName: "Transfer",
      topics: log.topics as [Hex, ...Hex[]],
      data: log.data,
    });
    const a = decoded.args as unknown as {
      from: Address;
      to: Address;
      value: bigint;
    };
    return { token: log.address, from: a.from, to: a.to, value: a.value };
  } catch {
    return null;
  }
}

export interface WithdrawalEventArgs {
  token: Address;
  src: Address;
  wad: bigint;
}

/**
 * WETH9 `Withdrawal(address indexed src, uint256 wad)`. A withdraw unwraps WETH
 * to ETH; it is not an ERC20 Transfer to 0x0, so the native-output path reads
 * this event instead.
 */
export function decodeWithdrawalLog(log: RawLog): WithdrawalEventArgs | null {
  if (log.topics[0]?.toLowerCase() !== WITHDRAWAL_TOPIC.toLowerCase()) {
    return null;
  }
  if (!log.address) return null;
  try {
    const decoded = decodeEventLog({
      abi: wethAbi,
      eventName: "Withdrawal",
      topics: log.topics as [Hex, ...Hex[]],
      data: log.data,
    });
    const a = decoded.args as unknown as { src: Address; wad: bigint };
    return { token: log.address, src: a.src, wad: a.wad };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Hook permission flags — lib/v4-core/src/libraries/Hooks.sol
// ---------------------------------------------------------------------------

export const HOOK_FLAGS: ReadonlyArray<{ bit: number; name: string }> = [
  { bit: 13, name: "beforeInitialize" },
  { bit: 12, name: "afterInitialize" },
  { bit: 11, name: "beforeAddLiquidity" },
  { bit: 10, name: "afterAddLiquidity" },
  { bit: 9, name: "beforeRemoveLiquidity" },
  { bit: 8, name: "afterRemoveLiquidity" },
  { bit: 7, name: "beforeSwap" },
  { bit: 6, name: "afterSwap" },
  { bit: 5, name: "beforeDonate" },
  { bit: 4, name: "afterDonate" },
  { bit: 3, name: "beforeSwapReturnsDelta" },
  { bit: 2, name: "afterSwapReturnsDelta" },
  { bit: 1, name: "afterAddLiquidityReturnsDelta" },
  { bit: 0, name: "afterRemoveLiquidityReturnsDelta" },
];

export interface HookPermissions {
  mask: bigint;
  bits: string;
  names: string[];
  beforeSwapReturnsDelta: boolean;
  afterSwapReturnsDelta: boolean;
  hasSwapDelta: boolean;
}

/** The low 14 bits of a hook address select which hooks v4 calls. */
export function hookPermissions(hook: Address): HookPermissions {
  const mask = BigInt(hook) & 0x3fffn;
  const names = HOOK_FLAGS.filter((f) => (mask & (1n << BigInt(f.bit))) !== 0n).map(
    (f) => f.name,
  );
  const before = (mask & (1n << 3n)) !== 0n;
  const after = (mask & (1n << 2n)) !== 0n;
  return {
    mask,
    bits: `0x${mask.toString(16)}`,
    names,
    beforeSwapReturnsDelta: before,
    afterSwapReturnsDelta: after,
    hasSwapDelta: before || after,
  };
}

// ---------------------------------------------------------------------------
// Swap direction
// ---------------------------------------------------------------------------

export interface SwapDirection {
  zeroForOne: boolean;
  amountIn: bigint;
  eventOut: bigint;
  inputIndex: 0 | 1;
  outputIndex: 0 | 1;
}

/**
 * Derive the trade direction from the v4 Swap event's caller deltas.
 * Returns null for a zero/zero or same-sign event (not a normal swap).
 */
export function parseSwapDirection(
  amount0: bigint,
  amount1: bigint,
): SwapDirection | null {
  if (amount0 > 0n && amount1 < 0n) {
    // received currency0, paid currency1
    return {
      zeroForOne: false,
      amountIn: -amount1,
      eventOut: amount0,
      inputIndex: 1,
      outputIndex: 0,
    };
  }
  if (amount1 > 0n && amount0 < 0n) {
    // received currency1, paid currency0
    return {
      zeroForOne: true,
      amountIn: -amount0,
      eventOut: amount1,
      inputIndex: 0,
      outputIndex: 1,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Settlement from ERC20 Transfer logs
// ---------------------------------------------------------------------------

export interface SettledResult {
  settled: bigint | null;
  recipient: Address | null;
  transferCount: number;
}

/**
 * Sum the output-token transfers to the trader.
 *
 * `candidates` is ordered final-recipient first (tx.from), then the v4 swap
 * sender (router). The final user's leg wins when it is at least 90% of the
 * router leg, so a router fee is measured against the trader while a 1-wei
 * dust transfer to tx.from cannot fake a 99% shortfall. Otherwise the router
 * leg (which is the pool -> router settlement) is used.
 */
export function selectSettled(
  transfers: TransferEventArgs[],
  outputCurrency: Address,
  candidates: Address[],
): SettledResult {
  const currency = outputCurrency.toLowerCase();
  const relevant = transfers.filter((t) => t.token.toLowerCase() === currency);

  const sums = new Map<string, SettledResult>();
  for (const candidate of candidates) {
    const key = candidate.toLowerCase();
    if (sums.has(key)) continue;
    const matches = relevant.filter((t) => t.to.toLowerCase() === key);
    const sum = matches.reduce((acc, t) => acc + t.value, 0n);
    sums.set(key, {
      settled: sum > 0n ? sum : null,
      recipient: sum > 0n ? candidate : null,
      transferCount: matches.length,
    });
  }

  const ordered = candidates
    .map((c) => sums.get(c.toLowerCase())!)
    .filter((r) => r.settled !== null);
  if (ordered.length === 0) {
    return { settled: null, recipient: null, transferCount: 0 };
  }

  if (ordered.length === 1) return ordered[0];

  const user = ordered[0];
  const router = ordered[1];
  if (user.settled! * 10n >= router.settled! * 9n) return user;
  return router;
}

// ---------------------------------------------------------------------------
// Quote comparison / verdict
// ---------------------------------------------------------------------------

export interface ComparisonInput {
  quoted: bigint | null;
  settled: bigint | null;
  eventOut: bigint;
  /**
   * True when no earlier PoolManager event touched this pool in the trade's
   * block. This says nothing about the hook's own storage, block.timestamp /
   * block.number (they differ at block-1) or the trade's hookData.
   */
  poolStateUnchanged: boolean;
  /** Ignore shortfalls smaller than this many basis points (rounding dust). */
  toleranceBps?: number;
}

export interface Comparison {
  hookTakeFromEvent: bigint | null;
  gapVsQuote: bigint | null;
  gapBps: number | null;
  verdict: Verdict;
  withinTolerance: boolean;
  /** The payout was above the quote by more than the tolerance. */
  aboveTolerance: boolean;
  /**
   * Why a comparable payout is still `unknown`. Only set for a payout that the
   * quote did not reproduce; every other unknown reason lives in the replay.
   */
  reason: "quote did not reproduce" | null;
}

export const DEFAULT_TOLERANCE_BPS = 0.1;

/** Absolute tolerance in quote base units for a bps setting. */
export function toleranceWei(quoted: bigint, toleranceBps: number): bigint {
  // toleranceBps basis points == quoted * toleranceBps / 10_000
  return (
    (quoted * BigInt(Math.max(1, Math.round(toleranceBps * 100)))) /
    1_000_000n
  );
}

/**
 * True when two observed gaps (settled - quoted) agree to within the same bps
 * tolerance. Re-checks use this instead of comparing verdict labels: two runs
 * can both say "shortfall" while measuring different shortfalls, and that is
 * not a reproduction.
 */
export function gapsAgree(
  a: bigint,
  b: bigint,
  quoted: bigint,
  toleranceBps: number = DEFAULT_TOLERANCE_BPS,
): boolean {
  const tolerance = toleranceWei(quoted, toleranceBps);
  const diff = a > b ? a - b : b - a;
  return diff <= tolerance;
}

export function compareOutcome(input: ComparisonInput): Comparison {
  const toleranceBps = input.toleranceBps ?? DEFAULT_TOLERANCE_BPS;
  const hookTakeFromEvent =
    input.settled === null ? null : input.eventOut - input.settled;

  const canCompare =
    input.quoted !== null && input.settled !== null && input.quoted > 0n;
  const gap = canCompare ? input.settled! - input.quoted! : null;
  const gapBps =
    gap === null ? null : Number((gap * 1_000_000n) / input.quoted!) / 100;

  const tolerance =
    input.quoted === null ? 0n : toleranceWei(input.quoted, toleranceBps);
  const withinTolerance =
    gap !== null && gap <= tolerance && gap >= -tolerance;
  const aboveTolerance = gap !== null && gap > tolerance;

  // A payout above the quote by more than the tolerance means the replay did
  // not reproduce the trade (different route, hookData, block-1 state or an
  // unrelated transfer). That could also mask a take, so it must not be
  // reported as clean.
  const reason: Comparison["reason"] =
    canCompare && aboveTolerance ? "quote did not reproduce" : null;

  // A gap is still reported when the pool state may have moved (information,
  // not proof), but the verdict may not claim proof in that case.
  const verdict: Verdict =
    !canCompare || !input.poolStateUnchanged
      ? "unknown"
      : aboveTolerance
        ? "unknown"
        : withinTolerance
          ? "clean"
          : "shortfall";

  return {
    hookTakeFromEvent,
    gapVsQuote: gap,
    gapBps,
    verdict,
    withinTolerance,
    aboveTolerance,
    reason,
  };
}

// ---------------------------------------------------------------------------
// Same-block pre-state check
// ---------------------------------------------------------------------------

/**
 * True if any PoolManager log for the same pool was emitted before the target
 * swap in the same block. When this is false the pool's own state at block-1
 * matches its state before the trade, so the quote is as close to pre-trade as
 * a public receipt allows. Hook storage, block.timestamp / block.number and
 * hookData can still differ; see forensics/NOTES.md.
 */
export function hasEarlierPoolLog(
  logs: Array<{ logIndex?: number | null }>,
  targetLogIndex: number,
): boolean {
  return logs.some(
    (l) =>
      l.logIndex !== null &&
      l.logIndex !== undefined &&
      l.logIndex < targetLogIndex,
  );
}

// ---------------------------------------------------------------------------
// PoolKey recovery from calldata
// ---------------------------------------------------------------------------

function strictAddress(word: string): Address | null {
  if (!/^0{24}[0-9a-fA-F]{40}$/.test(word)) return null;
  try {
    return getAddress(`0x${word.slice(24)}`);
  } catch {
    return null;
  }
}

function strictFee(word: string): number | null {
  try {
    const value = BigInt(`0x${word}`);
    return value <= 0xffffffn ? Number(value) : null;
  } catch {
    return null;
  }
}

function strictTickSpacing(word: string): number | null {
  try {
    const raw = BigInt(`0x${word}`);
    const signed = BigInt.asIntN(256, raw);
    if (signed < -8388608n || signed > 8388607n) return null;
    const expected = signed < 0n ? (1n << 256n) + signed : signed;
    if (raw !== expected) return null;
    return Number(signed);
  } catch {
    return null;
  }
}

/**
 * Find a PoolKey in transaction calldata by matching keccak(abi.encode(key))
 * against a known PoolId. Scans every byte offset because router calldata
 * nests keys inside dynamic bytes at 4 + 32k offsets.
 *
 * Two layouts are tried:
 *   [currency0, currency1, fee, tickSpacing, hooks]  (canonical)
 *   [currency1, fee, tickSpacing, hooks]             (some routers omit the
 *      native currency0 = address(0); verified on a Base Universal Router
 *      fork whose calldata key starts at currency1)
 *
 * The keccak match makes false positives impossible in practice.
 */
export function findPoolKeyInCalldata(
  input: Hex | undefined,
  poolId: Hex,
): PoolKey | null {
  if (!input || input.length < 2 + 128 * 2) return null;
  const hex = input.slice(2);
  const bytes = hex.length / 2;
  const target = poolId.toLowerCase();

  // Canonical 5-word key.
  for (let offset = 0; offset + 160 <= bytes; offset++) {
    const p = offset * 2;
    const currency0 = strictAddress(hex.slice(p, p + 64));
    if (!currency0) continue;
    const currency1 = strictAddress(hex.slice(p + 64, p + 128));
    if (!currency1) continue;
    if (BigInt(currency0) >= BigInt(currency1)) continue;
    const fee = strictFee(hex.slice(p + 128, p + 192));
    if (fee === null) continue;
    const tickSpacing = strictTickSpacing(hex.slice(p + 192, p + 256));
    if (tickSpacing === null) continue;
    const hooks = strictAddress(hex.slice(p + 256, p + 320));
    if (!hooks) continue;

    const key: PoolKey = { currency0, currency1, fee, tickSpacing, hooks };
    if (computePoolId(key).toLowerCase() === target) return key;
  }

  // Compact 4-word key for native-currency0 pools.
  for (let offset = 0; offset + 128 <= bytes; offset++) {
    const p = offset * 2;
    const currency1 = strictAddress(hex.slice(p, p + 64));
    if (!currency1 || BigInt(currency1) === 0n) continue;
    const fee = strictFee(hex.slice(p + 64, p + 128));
    if (fee === null) continue;
    const tickSpacing = strictTickSpacing(hex.slice(p + 128, p + 192));
    if (tickSpacing === null) continue;
    const hooks = strictAddress(hex.slice(p + 192, p + 256));
    if (!hooks) continue;

    const key: PoolKey = {
      currency0: "0x0000000000000000000000000000000000000000",
      currency1,
      fee,
      tickSpacing,
      hooks,
    };
    if (computePoolId(key).toLowerCase() === target) return key;
  }

  return null;
}
