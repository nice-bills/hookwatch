import { describe, expect, test } from "bun:test";
import { runCanary } from "../src/agentA";
import { compareCandidates, runTrader } from "../src/agentB";
import { RunLogger } from "../src/log";
import { createHookStatusLookup, parseEnsStatus } from "../src/lookup";
import type { PoolKey } from "../src/types";
import { fixture, poolByLabel } from "./helpers";

describe("agent B (trader)", () => {
  test("after the canary, refuses the planted pool, prefers the clean hook and reports loss avoided", async () => {
    const { deployment, chain, logger, lookupHookStatus, quote } = fixture();
    const hooked = deployment.pools.filter((p) => p.hooks !== "0x0000000000000000000000000000000000000000");
    await runCanary({ chain, pools: hooked, amountIn: 10n ** 15n, logger });

    const amountIn = 10n ** 18n;
    const result = await runTrader({
      chain,
      pools: hooked,
      tokenIn: deployment.tokens.hwUSD,
      tokenOut: deployment.tokens.hwETH,
      amountIn,
      logger,
      lookupHookStatus,
      quote,
    });

    expect(result.outcome).toBe("swapped");
    expect(result.chosen?.pool.label).toContain("disclosed-fee");
    expect(result.refused.map((c) => c.pool.label)).toEqual([
      "hwUSD/hwETH 0.30% + planted quote-dodging hook",
    ]);
    expect(result.quoted).toBe(997_000_000_000_000_000n);
    expect(result.settled).toBe(997_000_000_000_000_000n);
    expect(result.refused[0].status.source).toBe("ens+onchain");

    expect(result.lossAvoided).toHaveLength(1);
    expect(result.lossAvoided[0].worstGapBps).toBe(1800n);
    expect(result.lossAvoided[0].quoted).toBe(999_000_000_000_000_000n);
    expect(result.lossAvoided[0].amount).toBe(179_820_000_000_000_000n);

    const swap = logger.records.find((r) => r.agent === "trader" && r.action === "swap");
    expect(swap?.clean).toBe(true);
    expect(swap?.mode).toBe("Protect");
    const done = logger.records.find((r) => r.agent === "trader" && r.action === "done");
    expect(done?.outcome).toBe("swapped");

    // Nothing was recorded by the protected swap.
    expect(await chain.proofCount()).toBe(1n);
    expect((await chain.record(result.chosen!.pool.hooks)).cleanTrades).toBe(2n);
  });

  test("refuses every pool when all candidate hooks are flagged", async () => {
    const { deployment, chain, logger, lookupHookStatus, quote } = fixture();
    const planted = poolByLabel(deployment, "planted");
    await runCanary({ chain, pools: [planted], amountIn: 10n ** 15n, logger });

    const result = await runTrader({
      chain,
      pools: [planted],
      tokenIn: deployment.tokens.hwUSD,
      tokenOut: deployment.tokens.hwETH,
      amountIn: 10n ** 18n,
      logger,
      lookupHookStatus,
      quote,
    });

    expect(result.outcome).toBe("refused");
    expect(result.chosen).toBeUndefined();
    expect(logger.records.some((r) => r.agent === "trader" && r.action === "swap")).toBe(false);
    expect(logger.records.some((r) => r.action === "refused")).toBe(true);
  });

  test("a hook that turns malicious after the canary is stopped by Protect mode", async () => {
    const { deployment, chain, logger, lookupHookStatus, quote } = fixture();
    const honest = poolByLabel(deployment, "disclosed-fee");
    const planted = poolByLabel(deployment, "planted");
    await runCanary({ chain, pools: [honest], amountIn: 10n ** 15n, logger });

    // Same hook, now skimming: the record is stale, so only Protect mode can save the trade.
    honest.settlementBps = 8200;

    const result = await runTrader({
      chain,
      pools: [honest, planted],
      tokenIn: deployment.tokens.hwUSD,
      tokenOut: deployment.tokens.hwETH,
      amountIn: 10n ** 18n,
      logger,
      lookupHookStatus,
      quote,
    });

    expect(result.outcome).toBe("protected");
    expect(await chain.proofCount()).toBe(0n);
    expect(logger.records.some((r) => r.action === "protected")).toBe(true);
  });

  test("ENS flag overrides a clean on-chain record", async () => {
    const { deployment, chain, lookupHookStatus } = fixture();
    const honest = poolByLabel(deployment, "disclosed-fee");
    const status = await lookupHookStatus(honest.hooks);
    expect(status.flagged).toBe(false);
    expect(status.source).toBe("ens");

    const ensOnly = createHookStatusLookup({
      chain,
      ensNames: { [honest.hooks.toLowerCase()]: "liar.hookwatch.eth" },
      getText: async () => "flagged",
    });
    const liar = await ensOnly(honest.hooks);
    expect(liar.flagged).toBe(true);
    expect(liar.source).toBe("ens");
  });

  test("a clean ENS record cannot override an on-chain shortfall", async () => {
    const { deployment, chain } = fixture();
    const planted = poolByLabel(deployment, "planted");
    await runCanary({
      chain,
      pools: [planted],
      amountIn: 10n ** 15n,
      logger: new RunLogger({ echo: false }),
    });

    const lookup = createHookStatusLookup({
      chain,
      ensNames: { [planted.hooks.toLowerCase()]: "liar.hookwatch.eth" },
      getText: async () => "clean",
    });
    const status = await lookup(planted.hooks);
    expect(status.flagged).toBe(true);
    expect(status.source).toBe("ens+onchain");
  });

  test("falls back to on-chain records when ENS is not configured", async () => {
    const { deployment, chain, logger } = fixture();
    const planted = poolByLabel(deployment, "planted");
    await runCanary({ chain, pools: [planted], amountIn: 10n ** 15n, logger });
    const lookup = createHookStatusLookup({ chain });
    const status = await lookup(planted.hooks);
    expect(status.flagged).toBe(true);
    expect(status.source).toBe("onchain");
    expect(status.ensName).toBeUndefined();
  });

  test("ENS status is an exact match: prose is no opinion", () => {
    expect(parseEnsStatus("flagged")).toBe(true);
    expect(parseEnsStatus(" FLAGGED ")).toBe(true);
    expect(parseEnsStatus("clean")).toBe(false);
    expect(parseEnsStatus("flagged: settled below quote")).toBeNull();
    expect(parseEnsStatus("clean: 0.30% disclosed fee")).toBeNull();
    expect(parseEnsStatus("MALICIOUS")).toBeNull();
    expect(parseEnsStatus("unknown")).toBeNull();
    expect(parseEnsStatus(null)).toBeNull();
  });

  test("picks the best quote, not the most clean trades", async () => {
    const { deployment, chain, logger, lookupHookStatus, quote } = fixture();
    const hooked = deployment.pools.filter((p) => p.hooks !== "0x0000000000000000000000000000000000000000");
    await runCanary({ chain, pools: hooked, amountIn: 10n ** 15n, logger });
    const result = await runTrader({
      chain,
      pools: deployment.pools,
      tokenIn: deployment.tokens.hwUSD,
      tokenOut: deployment.tokens.hwETH,
      amountIn: 10n ** 18n,
      logger,
      lookupHookStatus,
      quote,
    });
    const noHook = result.evaluations.find((c) => c.pool.label.includes("no hook"))!;
    const clean = result.evaluations.find((c) => c.pool.label.includes("disclosed"))!;
    // The honest hook has a clean-trade record; the no-hook pool has none but pays more.
    expect(clean.status.record.cleanTrades).toBeGreaterThan(0n);
    expect(noHook.quote.amountOut).toBeGreaterThan(clean.quote.amountOut);
    expect(compareCandidates(noHook, clean)).toBeLessThan(0);
    expect(result.chosen?.pool.label).toContain("no hook");
  });

  test("a pool whose quote reverts is refused and the trader keeps going", async () => {
    const { deployment, chain, logger, lookupHookStatus, quote } = fixture();
    const honest = poolByLabel(deployment, "disclosed-fee");
    const planted = poolByLabel(deployment, "planted");
    await runCanary({ chain, pools: [honest], amountIn: 10n ** 15n, logger });

    const result = await runTrader({
      chain,
      pools: [honest, planted],
      tokenIn: deployment.tokens.hwUSD,
      tokenOut: deployment.tokens.hwETH,
      amountIn: 10n ** 18n,
      logger,
      lookupHookStatus,
      // The planted hook refuses to quote at all.
      quote: async (pool, zeroForOne, amountIn) => {
        if (pool.label.includes("planted")) throw new Error("execution reverted: QuoteFailed");
        return quote(pool, zeroForOne, amountIn);
      },
    });

    expect(result.outcome).toBe("swapped");
    expect(result.chosen?.pool.label).toContain("disclosed");
    const refusedQuote = result.refused.find((c) => c.pool.label.includes("planted"))!;
    expect(refusedQuote.quoteError).toContain("QuoteFailed");
    const candidate = logger.records.find(
      (r) => r.agent === "trader" && r.action === "candidate" && String(r.pool).includes("planted"),
    )!;
    expect(candidate.refusedReason).toBe("refused: quote reverted");
  });

  test("a transport error marks the pool unavailable, not refused", async () => {
    const { deployment, chain, logger, lookupHookStatus, quote } = fixture();
    const honest = poolByLabel(deployment, "disclosed-fee");
    const noHook = deployment.pools.find((p) => p.label.includes("no hook"))!;
    await runCanary({ chain, pools: [honest], amountIn: 10n ** 15n, logger });

    const result = await runTrader({
      chain,
      pools: [honest, noHook],
      tokenIn: deployment.tokens.hwUSD,
      tokenOut: deployment.tokens.hwETH,
      amountIn: 10n ** 18n,
      logger,
      lookupHookStatus,
      quote: async (pool, zeroForOne, amountIn) => {
        if (pool.label.includes("no hook")) throw new Error("fetch failed: ETIMEDOUT");
        return quote(pool, zeroForOne, amountIn);
      },
    });

    expect(result.outcome).toBe("swapped");
    expect(result.chosen?.pool.label).toContain("disclosed");
    expect(result.refused.some((c) => c.pool.label.includes("no hook"))).toBe(false);
    expect(result.unavailable.some((c) => c.pool.label.includes("no hook"))).toBe(true);
    // No shortfall estimate for a pool that was never refused.
    expect(result.lossAvoided).toHaveLength(0);
    expect(result.explanation).not.toContain("shortfall");
    expect(result.explanation).not.toContain("quote reverted");

    const candidate = logger.records.find(
      (r) => r.agent === "trader" && r.action === "candidate" && String(r.pool).includes("no hook"),
    )!;
    expect(candidate.skippedReason).toBe("unavailable");
    expect(candidate.refusedReason).toBeUndefined();
    expect(logger.records.some((r) => r.action === "candidate_refused")).toBe(false);
  });

  test("a guard quote that reverts refuses that pool and falls back to the next best", async () => {
    const { deployment, chain, logger, lookupHookStatus } = fixture();
    const honest = poolByLabel(deployment, "disclosed-fee");
    const noHook = deployment.pools.find((p) => p.label.includes("no hook"))!;
    await runCanary({ chain, pools: [honest], amountIn: 10n ** 15n, logger });

    // First quote per pool (the candidate quote) works; the second (the on-chain
    // guard quote) reverts for the no-hook pool, which had the best price.
    const calls = new Map<string, number>();
    const guarded = new Proxy(chain, {
      get(target, prop) {
        if (prop === "quote") {
          return async (key: PoolKey, zeroForOne: boolean, amountIn: bigint) => {
            const hook = key.hooks.toLowerCase();
            const n = calls.get(hook) ?? 0;
            calls.set(hook, n + 1);
            if (hook === noHook.hooks.toLowerCase() && n > 0) {
              throw new Error("execution reverted: QuoteFailed");
            }
            return target.quote(key, zeroForOne, amountIn);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const result = await runTrader({
      chain: guarded,
      pools: deployment.pools,
      tokenIn: deployment.tokens.hwUSD,
      tokenOut: deployment.tokens.hwETH,
      amountIn: 10n ** 18n,
      logger,
      lookupHookStatus,
      quote: async (pool, zeroForOne, amountIn) => ({
        amountOut: await guarded.quote(pool, zeroForOne, amountIn),
        source: "onchain" as const,
      }),
    });

    expect(result.outcome).toBe("swapped");
    expect(result.chosen?.pool.label).toContain("disclosed");
    expect(result.refused.some((c) => c.pool.label.includes("no hook") && c.quoteError)).toBe(true);
    expect(logger.records.some((r) => r.action === "candidate_refused")).toBe(true);
  });
});

