import { deterministicExplanation } from "./llm";
import type { RunLogger } from "./log";
import type { HookStatus, LookupHookStatus } from "./lookup";
import type { QuoteFn, QuoteResult } from "./quote";
import {
  ShortfallError,
  type ChainClient,
  type Pool,
  type TokenInfo,
} from "./types";
import { isContractRevert, minBigInt, sameAddress, toPoolKey, sepoliaTxLink } from "./util";

export type Candidate = {
  pool: Pool;
  zeroForOne: boolean;
  status: HookStatus;
  quote: QuoteResult;
  /** Set when the quote reverted; such a pool is refused, never routed through. */
  quoteError?: string;
  /** Set for a transport/timeout/API failure: skipped, not refused and not narrated. */
  unavailable?: string;
};

export type LossAvoided = {
  pool: string;
  hook: string;
  worstGapBps: bigint;
  /** Quoted output the trade would have expected from that pool. */
  quoted: bigint;
  /** Estimate only: quoted × worstGapBps / 10_000, not money actually saved. */
  amount: bigint;
  /** Where the flag came from. */
  source: HookStatus["source"];
};

export type TraderDecision = {
  trade: {
    tokenIn: string;
    tokenOut: string;
    amountIn: string;
    amountInFormatted: string;
  };
  chosen?: {
    pool: string;
    hook: string;
    cleanTrades: string;
    quoteOut: string;
  };
  refused: Array<{
    pool: string;
    hook: string;
    source: string;
    ensName?: string;
    ensValue?: string;
    cleanTrades: string;
    shortfalls: string;
    worstGapBps: string;
    quotedOutIfTried: string | null;
    reason: string;
  }>;
  /** `estimated` is always true: quote × worst gap, not money actually saved. */
  lossAvoided: Array<{ pool: string; amountOut: string; worstGapBps: string; estimated: boolean }>;
  rule: string;
};

export type TraderResult = {
  outcome: "swapped" | "refused" | "protected";
  evaluations: Candidate[];
  chosen?: Candidate;
  settled?: bigint;
  quoted?: bigint;
  minOut?: bigint;
  /** Set by the real client; dry mode has no transaction. */
  txHash?: `0x${string}`;
  explanation?: string;
  refused: Candidate[];
  unavailable: Candidate[];
  lossAvoided: LossAvoided[];
  reason?: string;
};

/**
 * Unflagged first, then the best quote. `cleanTrades` is "seen", not a trust score:
 * it is cheap to inflate, so it must not outrank price. A quote that reverted is
 * refused, and a smaller worst gap only breaks ties between equal quotes.
 */
export function compareCandidates(a: Candidate, b: Candidate): number {
  if (a.status.flagged !== b.status.flagged) return a.status.flagged ? 1 : -1;
  const aUnavailable = a.unavailable !== undefined;
  const bUnavailable = b.unavailable !== undefined;
  if (aUnavailable !== bUnavailable) return aUnavailable ? 1 : -1;
  const aFailed = a.quoteError !== undefined;
  const bFailed = b.quoteError !== undefined;
  if (aFailed !== bFailed) return aFailed ? 1 : -1;
  if (a.quote.amountOut !== b.quote.amountOut) return a.quote.amountOut > b.quote.amountOut ? -1 : 1;
  if (a.status.record.worstGapBps !== b.status.record.worstGapBps) {
    return a.status.record.worstGapBps < b.status.record.worstGapBps ? -1 : 1;
  }
  return a.pool.label.localeCompare(b.pool.label);
}

/** Flagged hooks and pools whose quote reverted are both refused. */
function isRefused(candidate: Candidate): boolean {
  return candidate.status.flagged || candidate.quoteError !== undefined;
}

function refusalReason(candidate: Candidate): string {
  return candidate.quoteError !== undefined ? "refused: quote reverted" : "flagged";
}

/** Pass each refusal's real reason and source to the fallback narrator. */
function narrateRefused(candidates: Candidate[]) {
  return candidates.map((c) => ({
    pool: c.pool.label,
    reason: refusalReason(c),
    source: c.status.source,
  }));
}

function directionFor(pool: Pool, tokenIn: TokenInfo, tokenOut: TokenInfo): boolean | null {
  if (sameAddress(pool.currency0, tokenIn.address) && sameAddress(pool.currency1, tokenOut.address)) {
    return true;
  }
  if (sameAddress(pool.currency1, tokenIn.address) && sameAddress(pool.currency0, tokenOut.address)) {
    return false;
  }
  return null;
}

function amountInFormatted(token: TokenInfo, amount: bigint): string {
  const whole = amount / 10n ** BigInt(token.decimals);
  const fraction = amount % 10n ** BigInt(token.decimals);
  return `${whole}.${fraction.toString().padStart(token.decimals, "0").replace(/0+$/, "") || "0"}`;
}

/**
 * Agent B, the trader: trusts the Hook Watch record (directly, or through the hook's
 * ENS `hookwatch.status` text record), refuses flagged hooks and reverted quotes,
 * picks the best quote among the rest, then swaps in Mode.Protect so a shortfall
 * reverts instead of paying out. The decision is deterministic; the optional LLM
 * only narrates it.
 */
export async function runTrader(opts: {
  chain: ChainClient;
  pools: Pool[];
  tokenIn: TokenInfo;
  tokenOut: TokenInfo;
  amountIn: bigint;
  logger: RunLogger;
  lookupHookStatus: LookupHookStatus;
  quote: QuoteFn;
  explain?: (decision: TraderDecision) => Promise<string | null>;
  slippageBps?: number;
}): Promise<TraderResult> {
  const slippageBps = opts.slippageBps ?? 50;
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) {
    throw new Error(`slippageBps must be an integer in [0, 10000], got ${slippageBps}`);
  }

  const matching = opts.pools.filter(
    (pool) => directionFor(pool, opts.tokenIn, opts.tokenOut) !== null,
  );
  if (matching.length === 0) {
    throw new Error(
      `No pool for ${opts.tokenIn.symbol} -> ${opts.tokenOut.symbol} in deployment ${opts.chain.kind}`,
    );
  }

  const evaluations: Candidate[] = [];
  for (const pool of matching) {
    const zeroForOne = directionFor(pool, opts.tokenIn, opts.tokenOut);
    if (zeroForOne === null) continue;
    const status = await opts.lookupHookStatus(pool.hooks);
    // A hook can make the quoter revert (for example only for sender == Quoter).
    // That must mark this pool refused, not abort the decision for every pool.
    // A transport/timeout/API failure is different: the pool is unavailable and is
    // skipped, never accused of a shortfall or of refusing to quote.
    let quote: QuoteResult;
    let quoteError: string | undefined;
    let unavailable: string | undefined;
    try {
      quote = await opts.quote(pool, zeroForOne, opts.amountIn);
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      if (isContractRevert(error)) {
        quoteError = message;
        quote = { amountOut: 0n, source: "onchain", note: "quote reverted" };
      } else {
        unavailable = message;
        quote = { amountOut: 0n, source: "onchain", note: "quote unavailable" };
      }
    }
    const candidate: Candidate = { pool, zeroForOne, status, quote, quoteError, unavailable };
    evaluations.push(candidate);

    opts.logger.log("trader", "candidate", {
      pool: pool.label,
      poolId: pool.poolId,
      hook: pool.hooks,
      zeroForOne,
      flagged: status.flagged,
      trustSource: status.source,
      ensName: status.ensName ?? null,
      ensValue: status.ensValue ?? null,
      cleanTrades: status.record.cleanTrades,
      shortfalls: status.record.shortfalls,
      worstGapBps: status.record.worstGapBps,
      quotedOut: quote.amountOut,
      quoteSource: quote.source,
      ...(quote.note ? { quoteNote: quote.note } : {}),
      ...(quoteError ? { quoteError, refusedReason: "refused: quote reverted" } : {}),
      ...(unavailable ? { unavailableError: unavailable, skippedReason: "unavailable" } : {}),
    });
  }

  const ranked = [...evaluations].sort(compareCandidates);
  const refused = ranked.filter(isRefused);
  const unavailable = ranked.filter((c) => c.unavailable !== undefined && !isRefused(c));
  const safe = ranked.filter((c) => !isRefused(c) && c.unavailable === undefined);

  // The contract quotes again on chain; use the smaller of the decision quote and the
  // pool's own quote so a Trading API route cannot set an unreachable minOut. If that
  // guard quote reverts, the pool is refused like any other quote revert and we try
  // the next-best candidate instead of aborting the whole trade.
  let chosen: Candidate | undefined;
  let guardQuote: bigint | undefined;
  for (const candidate of safe) {
    try {
      guardQuote = await opts.chain.quote(candidate.pool, candidate.zeroForOne, opts.amountIn);
      chosen = candidate;
      break;
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      if (isContractRevert(error)) {
        candidate.quoteError = message;
        refused.push(candidate);
        opts.logger.log("trader", "candidate_refused", {
          pool: candidate.pool.label,
          hook: candidate.pool.hooks,
          reason: "refused: quote reverted",
          quoteError: candidate.quoteError,
        });
      } else {
        candidate.unavailable = message;
        unavailable.push(candidate);
        opts.logger.log("trader", "candidate_unavailable", {
          pool: candidate.pool.label,
          hook: candidate.pool.hooks,
          reason: "unavailable (skipped, not refused)",
          error: message,
        });
      }
    }
  }
  refused.sort(compareCandidates);

  // Only a flagged pool has a recorded shortfall to estimate; a pool refused because
  // its quote reverted (or was unavailable) must not print an "avoided: 0" line.
  const lossAvoided: LossAvoided[] = refused
    .filter((c) => c.status.flagged && c.quoteError === undefined && c.quote.amountOut > 0n)
    .map((c) => ({
      pool: c.pool.label,
      hook: c.pool.hooks,
      worstGapBps: c.status.record.worstGapBps,
      quoted: c.quote.amountOut,
      amount: (c.quote.amountOut * c.status.record.worstGapBps) / 10_000n,
      source: c.status.source,
    }));

  const baseDecision: TraderDecision = {
    trade: {
      tokenIn: opts.tokenIn.symbol,
      tokenOut: opts.tokenOut.symbol,
      amountIn: opts.amountIn.toString(),
      amountInFormatted: amountInFormatted(opts.tokenIn, opts.amountIn),
    },
    refused: refused.map((c) => ({
      pool: c.pool.label,
      hook: c.pool.hooks,
      source: c.status.source,
      ensName: c.status.ensName,
      ensValue: c.status.ensValue,
      cleanTrades: c.status.record.cleanTrades.toString(),
      shortfalls: c.status.record.shortfalls.toString(),
      worstGapBps: c.status.record.worstGapBps.toString(),
      quotedOutIfTried: c.quoteError ? null : c.quote.amountOut.toString(),
      reason: refusalReason(c),
    })),
    lossAvoided: lossAvoided.map((l) => ({
      pool: l.pool,
      amountOut: l.amount.toString(),
      worstGapBps: l.worstGapBps.toString(),
      estimated: true,
    })),
    rule: "refuse flagged hooks and reverted quotes; among the rest pick the best quote; Protect mode reverts on any shortfall",
  };

  if (!chosen || guardQuote === undefined) {
    const refusalKinds = [
      refused.some((c) => c.status.flagged) ? "flagged" : null,
      refused.some((c) => c.quoteError !== undefined) ? "quote reverted" : null,
      unavailable.length > 0 ? "unavailable" : null,
    ].filter((kind): kind is string => kind !== null);
    const reason = `every candidate pool was unusable (${refusalKinds.join(", ") || "none"})`;
    const decision = { ...baseDecision, chosen: undefined };
    const explanation =
      (await opts.explain?.(decision).catch(() => null)) ??
      deterministicExplanation({
        chosen: undefined,
        refused: narrateRefused(refused),
        unavailable: unavailable.map((c) => c.pool.label),
        reason: `Every candidate pool was unusable (${refusalKinds.join(", ") || "none"}).`,
      });
    opts.logger.log("trader", "refused", {
      reason,
      explanation,
      refused: refused.map((c) => ({
        pool: c.pool.label,
        hook: c.pool.hooks,
        reason: refusalReason(c),
        ...(c.quoteError ? { quoteError: c.quoteError } : {}),
      })),
      unavailable: unavailable.map((c) => ({
        pool: c.pool.label,
        hook: c.pool.hooks,
        reason: "unavailable (skipped, not refused)",
        ...(c.unavailable ? { error: c.unavailable } : {}),
      })),
      lossAvoidedEstimate: lossAvoided,
    });
    return { outcome: "refused", evaluations, refused, unavailable, lossAvoided, explanation, reason };
  }

  const minOut =
    (minBigInt(chosen.quote.amountOut, guardQuote) * BigInt(10_000 - slippageBps)) / 10_000n;

  const decision: TraderDecision = {
    ...baseDecision,
    chosen: {
      pool: chosen.pool.label,
      hook: chosen.pool.hooks,
      cleanTrades: chosen.status.record.cleanTrades.toString(),
      quoteOut: chosen.quote.amountOut.toString(),
    },
  };

  let explanation: string | null = null;
  let explanationSource: "llm" | "fallback" = "fallback";
  if (opts.explain) {
    explanation = await opts.explain(decision).catch(() => null);
    if (explanation) explanationSource = "llm";
  }
  explanation ??=
    deterministicExplanation({
      chosen: chosen.pool.label,
      refused: narrateRefused(refused),
      unavailable: unavailable.map((c) => c.pool.label),
    });

  opts.logger.log("trader", "decision", {
    chosen: chosen.pool.label,
    chosenHook: chosen.pool.hooks,
    cleanTrades: chosen.status.record.cleanTrades,
    quoteSource: chosen.quote.source,
    decisionQuote: chosen.quote.amountOut,
    guardQuote,
    minOut,
    slippageBps,
    refused: refused.map((c) => c.pool.label),
    lossAvoidedEstimate: lossAvoided,
    explanation,
    explanationSource,
  });

  await opts.chain.ensureApproval(opts.tokenIn.address, opts.chain.hookWatch, opts.amountIn);

  let settled: bigint;
  let eventQuoted: bigint | undefined;
  let swapTxHash: `0x${string}` | undefined;
  try {
    const result = await opts.chain.guardedSwap({
      key: toPoolKey(chosen.pool),
      zeroForOne: chosen.zeroForOne,
      amountIn: opts.amountIn,
      minOut,
      mode: "Protect",
    });
    settled = result.settled;
    eventQuoted = result.quoted;
    swapTxHash = result.txHash;
    // The verdict is the receipt's GuardedSwap event, not a comparison we redo here.
    opts.logger.log("trader", "swap", {
      pool: chosen.pool.label,
      poolId: chosen.pool.poolId,
      hook: chosen.pool.hooks,
      zeroForOne: chosen.zeroForOne,
      amountIn: opts.amountIn,
      quoted: result.quoted,
      settled,
      clean: result.clean,
      minOut,
      txHash: result.txHash ?? null,
      txLink: result.txHash ? sepoliaTxLink(result.txHash) : null,
      mode: "Protect",
    });
  } catch (error) {
    if (error instanceof ShortfallError) {
      opts.logger.log("trader", "protected", {
        pool: chosen.pool.label,
        hook: chosen.pool.hooks,
        quoted: error.quoted,
        settled: error.settled,
        reason: "Protect mode reverted instead of paying the shortfall",
        explanation,
      });
      return {
        outcome: "protected",
        evaluations,
        chosen,
        refused,
        unavailable,
        lossAvoided,
        explanation,
        quoted: error.quoted,
        settled: error.settled,
        reason: "Protect mode reverted",
      };
    }
    throw error;
  }

  opts.logger.log("trader", "loss_avoided_estimate", {
    estimated: true,
    note: "quote × worstGapBps; an estimate, not money actually saved",
    refused: lossAvoided.map((l) => ({
      pool: l.pool,
      worstGapBps: l.worstGapBps,
      amount: l.amount,
      source: l.source,
    })),
    total: lossAvoided.reduce((sum, l) => sum + l.amount, 0n),
  });
  opts.logger.log("trader", "done", {
    outcome: "swapped",
    pool: chosen.pool.label,
    hook: chosen.pool.hooks,
    settled,
    explanation,
  });

  return {
    outcome: "swapped",
    evaluations,
    chosen,
    settled,
    quoted: eventQuoted,
    minOut,
    txHash: swapTxHash,
    explanation: explanation ?? undefined,
    refused,
    unavailable,
    lossAvoided,
  };
}
