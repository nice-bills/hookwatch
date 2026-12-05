import { describe, expect, test } from "bun:test";
import { runCanary } from "../src/agentA";
import { compareCandidates, runTrader } from "../src/agentB";
import { RunLogger } from "../src/log";
import { createHookStatusLookup, parseEnsStatus } from "../src/lookup";
import { fixture, poolByLabel } from "./helpers";

describe("agent B (trader)", () => {
  test("after the canary, refuses the planted pool, prefers the clean hook and reports loss avoided", async () => {
    const { deployment, chain, logger, lookupHookStatus, quote } = fixture();
    const hooked = deployment.pools.filter((p) => p.hooks !== "0x0000000000000000000000000000000000000000");
    await runCanary({ chain, pools: hooked, amountIn: 10n ** 15n, logger });

    const amountIn = 10n ** 18n;
    const result = await runTrader({
      chain,
      pools: deployment.pools,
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
      getText: async () => "flagged: quote dodging",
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
      getText: async () => "clean: trust me",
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

  test("parseEnsStatus understands the shared vocabulary", () => {
    expect(parseEnsStatus("flagged: settled below quote")).toBe(true);
    expect(parseEnsStatus("MALICIOUS")).toBe(true);
    expect(parseEnsStatus("clean: 0.30% disclosed fee")).toBe(false);
    expect(parseEnsStatus("honest hook")).toBe(false);
    expect(parseEnsStatus("unknown")).toBeNull();
    expect(parseEnsStatus(null)).toBeNull();
  });

  test("prefers more clean trades over a marginally better quote", async () => {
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
    expect(noHook.quote.amountOut).toBeGreaterThan(clean.quote.amountOut);
    expect(compareCandidates(noHook, clean)).toBeGreaterThan(0);
    expect(result.chosen?.pool.label).toContain("disclosed");
  });
});
