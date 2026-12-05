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
import { minBigInt, sameAddress, toPoolKey } from "./util";

export type Candidate = {
  pool: Pool;
  zeroForOne: boolean;
  status: HookStatus;
  quote: QuoteResult;
};

export type LossAvoided = {
  pool: string;
  hook: string;
  worstGapBps: bigint;
  /** Quoted output the trade would have expected from that pool. */
  quoted: bigint;
  /** quoted × worstGapBps / 10_000. */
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
    quotedOutIfTried: string;
  }>;
  lossAvoided: Array<{ pool: string; amountOut: string; worstGapBps: string }>;
  rule: string;
};

export type TraderResult = {
  outcome: "swapped" | "refused" | "protected";
  evaluations: Candidate[];
  chosen?: Candidate;
  settled?: bigint;
  quoted?: bigint;
  minOut?: bigint;
  explanation?: string;
  refused: Candidate[];
  lossAvoided: LossAvoided[];
  reason?: string;
};

/** Non-flagged first, then more clean trades, then smaller worst gap, then better quote. */
export function compareCandidates(a: Candidate, b: Candidate): number {
  if (a.status.flagged !== b.status.flagged) return a.status.flagged ? 1 : -1;
  if (a.status.record.cleanTrades !== b.status.record.cleanTrades) {
    return a.status.record.cleanTrades > b.status.record.cleanTrades ? -1 : 1;
  }
  if (a.status.record.worstGapBps !== b.status.record.worstGapBps) {
    return a.status.record.worstGapBps < b.status.record.worstGapBps ? -1 : 1;
  }
  if (a.quote.amountOut !== b.quote.amountOut) return a.quote.amountOut > b.quote.amountOut ? -1 : 1;
  return a.pool.label.localeCompare(b.pool.label);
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
 * ENS `hookwatch.status` text record), refuses flagged hooks, prefers hooks with more
 * clean trades, quotes, then swaps in Mode.Protect so a shortfall reverts instead of
 * paying out. The decision is deterministic; the optional LLM only narrates it.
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
    const quote = await opts.quote(pool, zeroForOne, opts.amountIn);
    const candidate: Candidate = { pool, zeroForOne, status, quote };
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
    });
  }

  const ranked = [...evaluations].sort(compareCandidates);
  const refused = ranked.filter((c) => c.status.flagged);
  const safe = ranked.filter((c) => !c.status.flagged);
  const lossAvoided: LossAvoided[] = refused.map((c) => ({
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
      quotedOutIfTried: c.quote.amountOut.toString(),
    })),
    lossAvoided: lossAvoided.map((l) => ({
      pool: l.pool,
      amountOut: l.amount.toString(),
      worstGapBps: l.worstGapBps.toString(),
    })),
    rule: "refuse flagged hooks; prefer more clean trades; Protect mode reverts on any shortfall",
  };

  if (!safe.length) {
    const decision = { ...baseDecision, chosen: undefined };
    const explanation =
      (await opts.explain?.(decision).catch(() => null)) ??
      deterministicExplanation({
        chosen: undefined,
        refused: refused.map((c) => c.pool.label),
        reason: "Every candidate hook has a recorded shortfall.",
      });
    opts.logger.log("trader", "refused", {
      reason: "all candidate hooks are flagged",
      explanation,
      refused: refused.map((c) => ({ pool: c.pool.label, hook: c.pool.hooks })),
      lossAvoided,
    });
    return { outcome: "refused", evaluations, refused, lossAvoided, explanation, reason: "all candidate hooks are flagged" };
  }

  const chosen = safe[0];
  // The contract quotes again on chain; use the smaller of the decision quote and the
  // pool's own quote so a Trading API route cannot set an unreachable minOut.
  const guardQuote = await opts.chain.quote(chosen.pool, chosen.zeroForOne, opts.amountIn);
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
      refused: refused.map((c) => c.pool.label),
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
    lossAvoided,
    explanation,
    explanationSource,
  });

  await opts.chain.ensureApproval(opts.tokenIn.address, opts.chain.hookWatch, opts.amountIn);

  let settled: bigint;
  try {
    const result = await opts.chain.guardedSwap({
      key: toPoolKey(chosen.pool),
      zeroForOne: chosen.zeroForOne,
      amountIn: opts.amountIn,
      minOut,
      mode: "Protect",
    });
    settled = result.settled;
    opts.logger.log("trader", "swap", {
      pool: chosen.pool.label,
      poolId: chosen.pool.poolId,
      hook: chosen.pool.hooks,
      zeroForOne: chosen.zeroForOne,
      amountIn: opts.amountIn,
      quoted: guardQuote,
      settled,
      clean: settled >= guardQuote,
      minOut,
      txHash: result.txHash ?? null,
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
        lossAvoided,
        explanation,
        quoted: error.quoted,
        settled: error.settled,
        reason: "Protect mode reverted",
      };
    }
    throw error;
  }

  opts.logger.log("trader", "loss_avoided", {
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
    quoted: guardQuote,
    minOut,
    explanation: explanation ?? undefined,
    refused,
    lossAvoided,
  };
}
