/**
 * Pure helpers for the wide Base scan: swap indexing, hook sampling and the
 * per-hook headline classification. No network, covered by offline tests.
 */

import type { PoolKey, Verdict } from "./decode";
import { parseSwapDirection } from "./decode";
import { NATIVE_CURRENCY } from "./chains";

export const NO_HOOK =
  "0x0000000000000000000000000000000000000000" as const;

export interface WideSwap {
  tx: string;
  block: number;
  index: number;
  id: string;
  amount0: bigint;
  amount1: bigint;
  sender: string;
}

export interface HookCandidate {
  swap: WideSwap;
  key: PoolKey;
  hook: string;
  firstInBlock: boolean;
  /** Output currency is native ETH (settlement needs a WETH-unwrap caveat). */
  nativeOut: boolean;
  /** The transaction swaps more than once, so the receipt is noisier. */
  multiSwapTx: boolean;
}

export function swapKey(swap: WideSwap): string {
  return `${swap.tx}:${swap.id}:${swap.index}`;
}

/**
 * Mark the first swap for each pool in each block. That swap's pool state at
 * `block - 1` is the only one that matches its pre-trade state.
 */
export function markFirstInBlock(swaps: WideSwap[]): Set<string> {
  const byPoolBlock = new Map<string, WideSwap[]>();
  for (const swap of swaps) {
    const k = `${swap.id}:${swap.block}`;
    const arr = byPoolBlock.get(k);
    if (arr) arr.push(swap);
    else byPoolBlock.set(k, [swap]);
  }
  const first = new Set<string>();
  for (const arr of byPoolBlock.values()) {
    arr.sort((a, b) => a.index - b.index);
    first.add(swapKey(arr[0]));
  }
  return first;
}

export function countSwapsByTx(swaps: WideSwap[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const swap of swaps) {
    counts.set(swap.tx, (counts.get(swap.tx) ?? 0) + 1);
  }
  return counts;
}

/**
 * Build replay candidates for every non-zero hook. A swap with a zero/zero
 * event or a missing direction is skipped (it cannot be replayed).
 */
export function buildCandidates(
  pools: Map<string, WideSwap[]>,
  keys: Map<string, PoolKey>,
  swaps: WideSwap[],
): Map<string, HookCandidate[]> {
  const first = markFirstInBlock(swaps);
  const txCounts = countSwapsByTx(swaps);
  const byHook = new Map<string, HookCandidate[]>();

  // Register every non-zero hook that has a resolved pool with swaps, even if
  // none of its swaps can be replayed. Those hooks must appear as "unknown"
  // (could not be checked), not silently disappear from N.
  for (const poolId of pools.keys()) {
    const key = keys.get(poolId);
    if (!key) continue;
    const hook = key.hooks.toLowerCase();
    if (hook === NO_HOOK) continue;
    if (!byHook.has(hook)) byHook.set(hook, []);
  }

  for (const [poolId, poolSwaps] of pools) {
    const key = keys.get(poolId);
    if (!key) continue;
    const hook = key.hooks.toLowerCase();
    if (hook === NO_HOOK) continue;
    for (const swap of poolSwaps) {
      const direction = parseSwapDirection(swap.amount0, swap.amount1);
      if (!direction) continue;
      const output =
        direction.outputIndex === 0 ? key.currency0 : key.currency1;
      const candidate: HookCandidate = {
        swap,
        key,
        hook,
        firstInBlock: first.has(swapKey(swap)),
        nativeOut: output.toLowerCase() === NATIVE_CURRENCY,
        multiSwapTx: (txCounts.get(swap.tx) ?? 0) > 1,
      };
      const arr = byHook.get(hook);
      if (arr) arr.push(candidate);
      else byHook.set(hook, [candidate]);
    }
  }
  return byHook;
}

export function candidateScore(c: HookCandidate): number {
  let score = 0;
  // First-in-block is by far the most important property.
  if (!c.firstInBlock) score += 10_000;
  // Native output cannot be settled from receipt logs; prefer ERC20 output.
  if (c.nativeOut) score += 1_000;
  // A single-swap transaction has the cleanest settlement attribution.
  if (c.multiSwapTx) score += 100;
  return score;
}

/**
 * Pick up to `limit` swaps for one hook. Prefers first-in-block, ERC20-output
 * and single-swap transactions, then spreads the picks across the window (and
 * across distinct transactions) so one busy pool or one moment in time cannot
 * fill the whole sample.
 */
export function pickHookSamples(
  candidates: HookCandidate[],
  limit: number,
): HookCandidate[] {
  const sorted = [...candidates].sort(
    (a, b) =>
      candidateScore(a) - candidateScore(b) ||
      a.swap.block - b.swap.block ||
      a.swap.index - b.swap.index,
  );
  const primary = sorted.filter((c) => c.firstInBlock);
  const dedupeByTx = (items: HookCandidate[]): HookCandidate[] => {
    const out: HookCandidate[] = [];
    const seen = new Set<string>();
    for (const c of items) {
      if (seen.has(c.swap.tx)) continue;
      seen.add(c.swap.tx);
      out.push(c);
    }
    return out;
  };
  const primaryUnique = dedupeByTx(primary);
  const source =
    primaryUnique.length >= limit
      ? primaryUnique
      : dedupeByTx([
          ...primary,
          ...sorted.filter((c) => !c.firstInBlock),
        ]);
  if (source.length <= limit) return source;
  if (limit <= 0) return [];
  if (limit === 1) return [source[0]];

  // Spread the picks evenly across the source, including both ends.
  const out: HookCandidate[] = [];
  for (let i = 0; i < limit; i++) {
    const index = Math.round((i * (source.length - 1)) / (limit - 1));
    const c = source[index];
    if (!out.includes(c)) out.push(c);
  }
  for (const c of source) {
    if (out.length >= limit) break;
    if (!out.includes(c)) out.push(c);
  }
  return out.slice(0, limit);
}

export interface SwapCheck {
  hook: string;
  verdict: Verdict;
  gapBps: number | null;
  txHash: string;
  /** Pool-level verdict and gap (what the PoolManager itself paid). */
  poolVerdict?: Verdict;
  poolGapBps?: number | null;
  /** Set when a shortfall was re-run and did not reproduce. */
  unconfirmed?: boolean;
  /** Set when a pool-level shortfall was re-run and did not reproduce. */
  poolUnconfirmed?: boolean;
}

export interface HookSummary {
  hook: string;
  swapsChecked: number;
  clean: number;
  shortfall: number;
  unknown: number;
  /** Most negative gapVsQuote observed; negative means settled below quote. */
  maxGapBps: number | null;
  /** Largest downside gap in bps (positive number, 0 when nothing was below quote). */
  maxShortfallBps: number | null;
  status: Verdict;
  shortfallTxs: string[];
  unconfirmedShortfallTxs: string[];
  /** Pool level: the PoolManager itself paid less than quoted. */
  poolClean: number;
  poolShortfall: number;
  poolUnknown: number;
  poolStatus: Verdict;
  poolMaxShortfallBps: number | null;
  poolShortfallTxs: string[];
}

export interface HookTotals {
  hooks: number;
  shortfall: number;
  clean: number;
  unknown: number;
  swaps: number;
  cleanSwaps: number;
  shortfallSwaps: number;
  unknownSwaps: number;
}

export function summarizeHooks(
  checks: SwapCheck[],
  hooks: string[],
): { hooks: HookSummary[]; totals: HookTotals; poolTotals: HookTotals } {
  const byHook = new Map<string, SwapCheck[]>();
  for (const check of checks) {
    const arr = byHook.get(check.hook);
    if (arr) arr.push(check);
    else byHook.set(check.hook, [check]);
  }
  // Hooks with no check at all (should not happen) are still reported as
  // unknown rather than dropped, so N stays honest.
  for (const hook of hooks) {
    if (!byHook.has(hook)) byHook.set(hook, []);
  }

  const summaries: HookSummary[] = [];
  for (const [hook, hookChecks] of byHook) {
    const confirmedShortfalls = hookChecks.filter(
      (c) => c.verdict === "shortfall" && !c.unconfirmed,
    );
    const unconfirmed = hookChecks.filter(
      (c) => c.verdict === "shortfall" && c.unconfirmed,
    );
    const gapValues = hookChecks
      .map((c) => c.gapBps)
      .filter((g): g is number => g !== null);
    const confirmedGapValues = hookChecks
      .filter((c) => !c.unconfirmed)
      .map((c) => c.gapBps)
      .filter((g): g is number => g !== null);
    const clean = hookChecks.filter((c) => c.verdict === "clean").length;
    // An unconfirmed shortfall is a swap that was neither confirmed clean nor
    // confirmed short, so it counts as unknown. Otherwise the three buckets
    // would not add up to the number of swaps.
    const unknown = hookChecks.filter(
      (c) => c.verdict === "unknown" || c.unconfirmed === true,
    ).length;
    const status: Verdict =
      confirmedShortfalls.length > 0
        ? "shortfall"
        : clean > 0
          ? "clean"
          : "unknown";
    const worstConfirmed =
      confirmedGapValues.length === 0
        ? null
        : Math.min(...confirmedGapValues);

    const poolVerdictOf = (c: SwapCheck): Verdict =>
      c.poolVerdict ?? "unknown";
    // A pool-level shortfall that a re-check did not reproduce is neither a
    // confirmed shortfall nor a confirmed clean, so it must count as unknown.
    const poolShortfalls = hookChecks.filter(
      (c) => poolVerdictOf(c) === "shortfall" && !c.poolUnconfirmed,
    );
    const poolClean = hookChecks.filter(
      (c) => poolVerdictOf(c) === "clean",
    ).length;
    const poolUnknown = hookChecks.filter(
      (c) => poolVerdictOf(c) === "unknown" || c.poolUnconfirmed === true,
    ).length;
    const poolStatus: Verdict =
      poolShortfalls.length > 0
        ? "shortfall"
        : poolClean > 0
          ? "clean"
          : "unknown";
    const poolGapValues = hookChecks
      .filter(
        (c) => poolVerdictOf(c) === "shortfall" && !c.poolUnconfirmed,
      )
      .map((c) => c.poolGapBps)
      .filter((g): g is number => g !== null);
    const poolWorst =
      poolGapValues.length === 0 ? null : Math.min(...poolGapValues);

    summaries.push({
      hook,
      swapsChecked: hookChecks.length,
      clean,
      shortfall: confirmedShortfalls.length,
      unknown,
      maxGapBps:
        gapValues.length === 0 ? null : Math.min(...gapValues),
      maxShortfallBps:
        worstConfirmed === null
          ? null
          : Math.max(0, -worstConfirmed),
      status,
      shortfallTxs: confirmedShortfalls.map((c) => c.txHash),
      unconfirmedShortfallTxs: unconfirmed.map((c) => c.txHash),
      poolClean,
      poolShortfall: poolShortfalls.length,
      poolUnknown,
      poolStatus,
      poolMaxShortfallBps:
        poolWorst === null ? null : Math.max(0, -poolWorst),
      poolShortfallTxs: poolShortfalls.map((c) => c.txHash),
    });
  }

  summaries.sort(
    (a, b) =>
      b.swapsChecked - a.swapsChecked ||
      (a.maxGapBps ?? 0) - (b.maxGapBps ?? 0) ||
      a.hook.localeCompare(b.hook),
  );

  const totals: HookTotals = {
    hooks: summaries.length,
    shortfall: summaries.filter((h) => h.status === "shortfall").length,
    clean: summaries.filter((h) => h.status === "clean").length,
    unknown: summaries.filter((h) => h.status === "unknown").length,
    swaps: checks.length,
    cleanSwaps: checks.filter((c) => c.verdict === "clean").length,
    shortfallSwaps: checks.filter(
      (c) => c.verdict === "shortfall" && !c.unconfirmed,
    ).length,
    unknownSwaps: checks.filter(
      (c) => c.verdict === "unknown" || c.unconfirmed === true,
    ).length,
  };
  const poolTotals: HookTotals = {
    hooks: summaries.length,
    shortfall: summaries.filter((h) => h.poolStatus === "shortfall").length,
    clean: summaries.filter((h) => h.poolStatus === "clean").length,
    unknown: summaries.filter((h) => h.poolStatus === "unknown").length,
    swaps: checks.length,
    cleanSwaps: checks.filter((c) => (c.poolVerdict ?? "unknown") === "clean")
      .length,
    shortfallSwaps: checks.filter(
      (c) => (c.poolVerdict ?? "unknown") === "shortfall" && !c.poolUnconfirmed,
    ).length,
    unknownSwaps: checks.filter(
      (c) => (c.poolVerdict ?? "unknown") === "unknown" || c.poolUnconfirmed,
    ).length,
  };
  return { hooks: summaries, totals, poolTotals };
}

/**
 * Human one-liner for the published number. Kept in code so the JSON, the
 * markdown and the CLI summary cannot drift apart.
 */
export function headline(totals: HookTotals): string {
  return `of ${totals.hooks} hooks with real trades on Base, ${totals.shortfall} settled worse than quoted, ${totals.clean} settled clean, ${totals.unknown} could not be checked`;
}

/**
 * Pool-level headline: "settled worse" means the PoolManager itself paid less
 * than the quote, so a fee taken after the pool does not count.
 */
export function poolHeadline(totals: HookTotals): string {
  return `of ${totals.hooks} hooks with real trades on Base, ${totals.shortfall} made the pool itself pay less than quoted, ${totals.clean} settled clean at pool level, ${totals.unknown} could not be checked`;
}

/** Re-export for callers that want the same comparison as the replay. */
