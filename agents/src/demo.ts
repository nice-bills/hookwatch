#!/usr/bin/env bun
import { join } from "node:path";
import { getAddress, parseUnits } from "viem";
import { runCanary } from "./agentA";
import { runTrader } from "./agentB";
import {
  defaultPair,
  loadChainConfig,
  loadDeployment,
  packageRoot,
  tokenBySymbolOrAddress,
} from "./config";
import { DryChain } from "./dry";
import { createEnsTextGetter, hookEnsName, hooksNamespace } from "./ens";
import { deterministicExplanation, explainDecision } from "./llm";
import { RunLogger } from "./log";
import { createHookStatusLookup, type EnsTextGetter } from "./lookup";
import { createQuoteFn } from "./quote";
import { isZeroAddress, type ChainClient, type TokenInfo } from "./types";
import { bpsAsPercent, formatAmount } from "./util";

const argv = process.argv.slice(2);
const has = (name: string) => argv.includes(name);
const valueOf = (name: string) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};

function outputTokenFor(swap: { pool: { currency0: string; currency1: string }; zeroForOne: boolean }, tokens: TokenInfo[]): TokenInfo {
  const address = swap.zeroForOne ? swap.pool.currency1 : swap.pool.currency0;
  return tokens.find((t) => t.address.toLowerCase() === address.toLowerCase()) ?? tokens[1];
}

async function main(): Promise<void> {
  const dry = has("--dry");
  const config = loadChainConfig();
  const deployment = loadDeployment({
    preferFixture: dry,
    deploymentPath: valueOf("--deployment"),
    fixturePath: valueOf("--fixture"),
  });
  if (!dry && deployment.source.startsWith("fixture:")) {
    throw new Error("No real deployment found; run the deploy lane, or use --dry against the fixture.");
  }

  const [defaultIn, defaultOut] = defaultPair(deployment);
  const tokenIn = valueOf("--token-in")
    ? tokenBySymbolOrAddress(deployment, valueOf("--token-in")!)
    : defaultIn;
  const tokenOut = valueOf("--token-out")
    ? tokenBySymbolOrAddress(deployment, valueOf("--token-out")!)
    : defaultOut;
  const amountIn = parseUnits(valueOf("--amount") ?? "1", tokenIn.decimals);

  const chain: ChainClient = dry
    ? new DryChain({ deployment })
    : await (async () => {
        const { createViemChain } = await import("./viemChain");
        return createViemChain({
          rpcUrl: valueOf("--rpc") ?? process.env.RPC_URL ?? "http://127.0.0.1:8547",
          hookWatch: deployment.hookWatch,
          quoter: config.uniswap.v4Quoter,
          chainId: deployment.chainId,
          privateKey: process.env.ANVIL_PRIVATE_KEY,
        });
      })();

  const logPath =
    valueOf("--log") ?? process.env.HOOKWATCH_RUN_LOG ?? join(packageRoot, "out/run.jsonl");
  const logger = new RunLogger({ filePath: logPath, echo: true, truncate: !has("--append") });

  // Every hook has a subname by construction: <hook hex, no 0x>.hooks.hookwatch.eth.
  // It is derived locally with the same scheme as ens/src/names.ts, so the lookup no
  // longer depends on the deployment file or config carrying an `ensName`.
  const ensNames: Record<string, string> = {};
  for (const hook of deployment.hooks) {
    ensNames[hook.address.toLowerCase()] = hookEnsName(hook.address);
  }
  for (const hook of deployment.hooks) {
    if (hook.ensName) ensNames[hook.address.toLowerCase()] = hook.ensName;
  }
  const configuredLookup = config.ens?.lookup ?? {};
  for (const [address, name] of Object.entries(configuredLookup)) {
    try {
      ensNames[getAddress(address).toLowerCase()] ??= name;
    } catch {
      // ignore malformed optional config
    }
  }

  const getText: EnsTextGetter | undefined = has("--no-ens")
    ? undefined
    : dry
      ? async (name) => {
          const hook = deployment.hooks.find(
            (h) => hookEnsName(h.address) === name || h.ensName === name,
          );
          return hook?.ensStatus ?? null;
        }
      : createEnsTextGetter({
          // Sepolia (or the anvil fork of it), never mainnet. Same precedence as the
          // chain RPC below: an explicit ENS_RPC_URL wins, then --rpc, then RPC_URL.
          rpcUrl:
            process.env.ENS_RPC_URL ??
            valueOf("--rpc") ??
            process.env.RPC_URL ??
            "http://127.0.0.1:8547",
          universalResolver: config.ens.universalResolver,
        });

  const lookupHookStatus = createHookStatusLookup({ chain, ensNames, getText });

  const quote = createQuoteFn({
    chain,
    tradingApiUrl: config.uniswap.tradingApi,
    apiKey: dry ? undefined : process.env.UNISWAP_API_KEY,
    chainId: deployment.chainId,
    swapper: chain.account(),
  });

  const tokens = Object.values(deployment.tokens);
  const allPools = deployment.pools;

  console.log(`\n=== Hook Watch agents — ${dry ? "dry run on fixture" : "local anvil fork"} ===`);
  console.log(`deployment: ${deployment.source}`);
  console.log(`HookWatch: ${deployment.hookWatch}    trader: ${chain.account()}`);
  console.log(`pools: ${allPools.map((p) => p.label).join(" | ")}`);
  console.log(`trade: ${formatAmount(amountIn, tokenIn.decimals)} ${tokenIn.symbol} -> ${tokenOut.symbol}`);
  console.log(
    `ENS lookup: ${
      getText
        ? `enabled (hookwatch.status under ${hooksNamespace()})`
        : "disabled (on-chain records only)"
    }\n`,
  );

  // The canary only needs to probe pools that actually have a hook; a pool with no
  // hook has nothing to accuse, so it stays out of the canary run.
  const canaryPools = allPools.filter((p) => !isZeroAddress(p.hooks));
  const canaryAmount = amountIn / 1000n > 0n ? amountIn / 1000n : 1n;
  const canary = await runCanary({ chain, pools: canaryPools, amountIn: canaryAmount, logger });

  for (const swap of canary.swaps) {
    const outToken = outputTokenFor(swap, tokens);
    const verdict = swap.clean
      ? "clean"
      : `${bpsAsPercent(swap.gapBps)} short, proof #${swap.proofId ?? "?"}`;
    console.log(
      `[canary] ${swap.pool.label}: quoted ${formatAmount(swap.quoted, outToken.decimals)} ${outToken.symbol}, got ${formatAmount(swap.settled, outToken.decimals)} — ${verdict}`,
    );
  }

  const explain = has("--no-llm")
    ? undefined
    : (decision: Parameters<typeof explainDecision>[0]) =>
        explainDecision(decision, {
          timeoutMs: Number(process.env.HOOKWATCH_LLM_TIMEOUT_MS ?? 15_000),
        });

  // The trader considers every matching pool, including a pool with no hook: if every
  // hooked pool is refused, a plain pool can still fill the trade. The canary above
  // still probes only hooked pools, since a pool with no hook has nothing to accuse.
  const trader = await runTrader({
    chain,
    pools: allPools,
    tokenIn,
    tokenOut,
    amountIn,
    logger,
    lookupHookStatus,
    quote,
    explain,
    slippageBps: Number(process.env.HOOKWATCH_SLIPPAGE_BPS ?? 50),
  });

  if (trader.unavailable.length > 0) {
    console.log(
      `[trader] skipped (unavailable, not refused): ${trader.unavailable
        .map((c) => `${c.pool.label} (${c.unavailable})`)
        .join(", ")}`,
    );
  }

  if (trader.refused.length > 0) {
    console.log(
      `[trader] refused: ${trader.refused
        .map((c) => {
          if (c.quoteError) return `${c.pool.label} (refused: quote reverted)`;
          // Only name the ENS mirror when the verdict actually used it (not --no-ens).
          const ens = c.status.source.includes("ens") && c.status.ensName
            ? `: ${c.status.ensName}`
            : "";
          return `${c.pool.label} (${c.status.source}${ens})`;
        })
        .join(", ")}`,
    );
  }

  if (trader.outcome === "swapped" && trader.chosen) {
    const outToken = outputTokenFor(trader.chosen, tokens);
    console.log(
      `[trader] routed through ${trader.chosen.pool.label}: expected ${formatAmount(trader.quoted ?? 0n, outToken.decimals)} ${outToken.symbol}, settled ${formatAmount(trader.settled ?? 0n, outToken.decimals)}`,
    );
    for (const loss of trader.lossAvoided) {
      console.log(
        `[trader] estimated loss avoided: ${formatAmount(loss.amount, outToken.decimals)} ${outToken.symbol} = ${formatAmount(loss.quoted, outToken.decimals)} × ${bpsAsPercent(loss.worstGapBps)} (${loss.pool}) — estimate, not money saved`,
      );
    }
  } else if (trader.outcome === "protected") {
    console.log(
      `[trader] PROTECTED: ${trader.chosen?.pool.label ?? "pool"} reverted instead of paying the shortfall`,
    );
  } else {
    console.log("[trader] REFUSED: every candidate was flagged or refused to quote, so no swap was sent");
  }

  const narration = trader.explanation ?? deterministicExplanation({ chosen: undefined });
  console.log(`\n[explanation] ${narration}`);

  logger.log("system", "demo", {
    mode: dry ? "dry" : "anvil",
    deployment: deployment.source,
    canaryShortfalls: canary.shortfalls.length,
    traderOutcome: trader.outcome,
    chosen: trader.chosen?.pool.label ?? null,
    lossAvoidedEstimate: trader.lossAvoided,
    logPath,
  });

  if (trader.outcome !== "swapped") process.exitCode = 1;
}

main().catch((error) => {
  console.error(`demo failed: ${(error as Error).message}`);
  process.exitCode = 1;
});
