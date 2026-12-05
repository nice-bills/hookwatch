#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAddress, parseUnits, type Address } from "viem";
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
import { agentEnsNames, RunLogger } from "./log";
import { createHookStatusLookup, type EnsTextGetter } from "./lookup";
import { checkUniswapRoute, createQuoteFn } from "./quote";
import { isZeroAddress, type ChainClient, type TokenInfo } from "./types";
import { bpsAsPercent, formatAmount, sepoliaTxLink } from "./util";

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

/**
 * Live mode preflight: if the wallet cannot cover the input it is about to spend, try
 * TestToken.mint. That function is deployer-only (contracts/script/TestToken.sol), so a
 * wallet that is not the deployer gets a clear "send tokens here" error instead of a
 * failed swap. Never runs in dry mode or against anvil unless --live is set.
 */
async function ensureLiveTokenBalance(opts: {
  chain: ChainClient;
  token: TokenInfo;
  owner: Address;
  needed: bigint;
}): Promise<void> {
  const { chain, token, owner, needed } = opts;
  const before = await chain.balanceOf(token.address, owner);
  if (before >= needed) return;
  const deficit = needed - before;
  if (!chain.mintTestToken) {
    throw new Error(
      `Live wallet ${owner} has ${formatAmount(before, token.decimals)} ${token.symbol}, needs ${formatAmount(needed, token.decimals)}`,
    );
  }
  console.log(
    `[live] ${token.symbol} balance ${formatAmount(before, token.decimals)} < needed ${formatAmount(needed, token.decimals)}; trying TestToken.mint for the difference`,
  );
  try {
    await chain.mintTestToken(token.address, owner, deficit);
  } catch (error) {
    const detail = ((error as Error)?.message ?? String(error)).split("\n")[0].slice(0, 200);
    throw new Error(
      `Live wallet ${owner} has no ${token.symbol} to trade and cannot mint it: TestToken.mint is deployer-only (contracts/script/TestToken.sol). Send at least ${formatAmount(deficit, token.decimals)} ${token.symbol} to ${owner}. Underlying error: ${detail}`,
    );
  }
  const after = await chain.balanceOf(token.address, owner);
  if (after < needed) {
    throw new Error(
      `Live wallet ${owner} still has only ${formatAmount(after, token.decimals)} ${token.symbol} after minting`,
    );
  }
  console.log(`[live] minted ${token.symbol}; balance is now ${formatAmount(after, token.decimals)}`);
}

async function main(): Promise<void> {
  const dry = has("--dry");
  const live = has("--live") || process.env.HOOKWATCH_LIVE === "1";
  if (dry && live) throw new Error("--dry and --live are mutually exclusive");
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

  // Live defaults to Sepolia's public RPC; every other run stays on the local anvil fork.
  const defaultRpc = live
    ? (config.publicRpc ?? "https://ethereum-sepolia-rpc.publicnode.com")
    : "http://127.0.0.1:8547";
  const rpcUrl = valueOf("--rpc") ?? process.env.RPC_URL ?? defaultRpc;

  const agentNames = agentEnsNames();
  const logPath =
    valueOf("--log") ?? process.env.HOOKWATCH_RUN_LOG ?? join(packageRoot, "out/run.jsonl");
  // Logger first: the chain client reports every transaction hash through it.
  const logger = new RunLogger({
    filePath: logPath,
    echo: true,
    truncate: !has("--append"),
    agentNames,
  });

  const chain: ChainClient = dry
    ? new DryChain({ deployment })
    : await (async () => {
        const { createViemChain } = await import("./viemChain");
        return createViemChain({
          rpcUrl,
          hookWatch: deployment.hookWatch,
          quoter: config.uniswap.v4Quoter,
          chainId: deployment.chainId,
          privateKey: process.env.ANVIL_PRIVATE_KEY,
          live,
          privateKeyFile: process.env.HOOKWATCH_KEY_FILE,
          onTx: (tx) =>
            logger.log("system", "tx", {
              txKind: tx.kind,
              txHash: tx.hash,
              txLink: tx.link,
            }),
        });
      })();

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
          // Sepolia (or the anvil fork of it), never mainnet. An explicit ENS_RPC_URL
          // wins; otherwise reads share the chain RPC resolved above.
          rpcUrl: process.env.ENS_RPC_URL ?? rpcUrl,
          universalResolver: config.ens.universalResolver,
        });

  const lookupHookStatus = createHookStatusLookup({ chain, ensNames, getText });

  const quote = createQuoteFn({ chain });
  // Uniswap only indexes the real Sepolia pools, so the Trading API cross-check runs
  // in --live mode only. The key is read from a file and never printed or logged.
  const uniswapApiKey = live ? readUniswapApiKey() : undefined;

  const tokens = Object.values(deployment.tokens);
  const allPools = deployment.pools;

  const modeLabel = dry ? "dry run on fixture" : live ? "LIVE on Sepolia" : "local anvil fork";
  console.log(`\n=== Hook Radar agents — ${modeLabel} ===`);
  console.log(`deployment: ${deployment.source}`);
  console.log(`Hook Radar: ${deployment.hookWatch}    wallet: ${chain.account()}`);
  console.log(`agents: ${agentNames.canary} (canary) | ${agentNames.trader} (trader)`);
  if (live) console.log(`explorer: ${sepoliaTxLink("<hash>")} (every tx hash is printed and logged)`);
  // Explorer links only exist for real Sepolia; a fork tx is shown as a bare hash.
  const txRef = (hash: string) => (live ? sepoliaTxLink(hash) : `${hash} (local fork)`);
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

  // Live mode only: make sure the wallet can cover every input it will spend. The
  // canary spends canaryAmount per hooked pool, and the trader spends amountIn once.
  if (live) {
    const needed = new Map<string, { token: TokenInfo; amount: bigint }>();
    const addNeed = (address: Address, amount: bigint) => {
      const token =
        tokens.find((t) => t.address.toLowerCase() === address.toLowerCase()) ?? {
          address,
          symbol: address.slice(0, 10),
          decimals: 18,
        };
      const key = token.address.toLowerCase();
      const previous = needed.get(key);
      needed.set(key, { token, amount: (previous?.amount ?? 0n) + amount });
    };
    for (const pool of canaryPools) {
      addNeed((pool.zeroForOne ?? true) ? pool.currency0 : pool.currency1, canaryAmount);
    }
    addNeed(tokenIn.address, amountIn);
    for (const { token, amount } of needed.values()) {
      await ensureLiveTokenBalance({ chain, token, owner: chain.account(), needed: amount });
    }
  }

  const canary = await runCanary({ chain, pools: canaryPools, amountIn: canaryAmount, logger });

  for (const swap of canary.swaps) {
    const outToken = outputTokenFor(swap, tokens);
    const verdict = swap.clean
      ? "clean"
      : `${bpsAsPercent(swap.gapBps)} short, proof #${swap.proofId ?? "?"}`;
    console.log(
      `[canary] ${swap.pool.label}: quoted ${formatAmount(swap.quoted, outToken.decimals)} ${outToken.symbol}, got ${formatAmount(swap.settled, outToken.decimals)} — ${verdict}${swap.txHash ? `  tx: ${txRef(swap.txHash)}` : ""}`,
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
  // Uniswap's own best route, checked by Hook Radar BEFORE the trader signs anything.
  let uniswapQuote: bigint | undefined;
  if (uniswapApiKey) {
    try {
      const check = await checkUniswapRoute({
        endpoint: config.uniswap.tradingApi,
        apiKey: uniswapApiKey,
        chainId: deployment.chainId,
        tokenIn: tokenIn.address,
        tokenOut: tokenOut.address,
        amountIn,
        swapper: chain.account(),
        verdictFor: async (hook) => {
          const status = await lookupHookStatus(hook);
          if (status.flagged) return "flagged";
          return status.record.cleanTrades > 0n ? "clean" : "unknown";
        },
      });
      uniswapQuote = check.route.amountOut;
      const via = check.verdicts
        .map((v) => (isZeroAddress(v.hook) ? "no-hook pool" : `${hookEnsName(v.hook)} (${v.verdict})`))
        .join(", ");
      const verdict =
        check.overall === "flagged"
          ? "WARNING: Uniswap's route uses a flagged hook; the trader will not take it"
          : check.overall === "unverified"
            ? "route not verified (a hook Hook Radar has never seen, or no v4 legs parsed)"
            : "every hook on the route is clean";
      console.log(
        `[uniswap] Trading API best route: ${formatAmount(check.route.amountOut, tokenOut.decimals)} ${tokenOut.symbol} via ${via || "unknown pool"} — Hook Radar: ${verdict}`,
      );
      logger.log("system", "uniswap-route", {
        amountOut: check.route.amountOut.toString(),
        verdicts: check.verdicts,
        overall: check.overall,
        routeString: check.route.routeString ?? null,
      });
    } catch (error) {
      console.log(`[uniswap] Trading API cross-check unavailable: ${(error as Error).message}`);
    }
  }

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

  if (uniswapQuote !== undefined && trader.outcome === "swapped" && trader.quoted !== undefined) {
    // Both numbers are pre-swap quotes for the same amount, taken seconds apart.
    const diff = trader.quoted - uniswapQuote;
    const abs = formatAmount(diff < 0n ? -diff : diff, tokenOut.decimals);
    const text =
      diff === 0n
        ? "matches Uniswap's route exactly"
        : `quoted ${abs} ${tokenOut.symbol} ${diff > 0n ? "more" : "less"} than Uniswap's route`;
    console.log(`[uniswap] Hook Radar's clean route ${text} (both quoted before the swap)`);
  }

  if (trader.outcome === "swapped" && trader.chosen) {
    const outToken = outputTokenFor(trader.chosen, tokens);
    console.log(
      `[trader] routed through ${trader.chosen.pool.label}: expected ${formatAmount(trader.quoted ?? 0n, outToken.decimals)} ${outToken.symbol}, settled ${formatAmount(trader.settled ?? 0n, outToken.decimals)}${trader.txHash ? `  tx: ${txRef(trader.txHash)}` : ""}`,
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
    mode: dry ? "dry" : live ? "live" : "anvil",
    deployment: deployment.source,
    wallet: chain.account(),
    agents: agentNames,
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

/** UNISWAP_API_KEY, else UNISWAP_API_KEY_FILE, else ~/.config/hookwatch/uniswap-api-key. */
function readUniswapApiKey(): string | undefined {
  if (process.env.UNISWAP_API_KEY) return process.env.UNISWAP_API_KEY.trim();
  const file =
    process.env.UNISWAP_API_KEY_FILE ?? join(homedir(), ".config/hookwatch/uniswap-api-key");
  if (!existsSync(file)) return undefined;
  const key = readFileSync(file, "utf8").trim();
  return key || undefined;
}
