import { readFileSync } from "node:fs";
import { getAddress, isAddress, type Address } from "viem";
import {
  SEPOLIA_CHAIN_ID,
  SEPOLIA_DEFAULTS,
  checkHook,
  createEnsTextReader,
  hookEnsName,
  hooksNamespace,
  type HookStatus,
} from "@hookwatch/sdk";
import { BASE_CHAIN_ID } from "./base-scan.js";
import { probeStep, type LiveVerdict, type ProbeStepResult, type V4Leg } from "./probe.js";
import {
  LIVE_CAVEAT,
  UserInputError,
  firstLine,
  parseAddress,
  parseAmount,
  safeQuoteTool,
  short,
  withTimeout,
  type SafeQuoteDeps,
} from "./tools.js";

/**
 * `find_route`: pick the safest pool for a swap pair without knowing a hook address.
 *
 * Candidate pools come from the `hookwatch.pools` text record on `hookwatch.eth`
 * (Sepolia), or from the bundled `mcp/data/sepolia-pools.json` copy when the record
 * is missing or unreadable. Every candidate is checked twice: Hook Radar's recorded
 * verdict for its hook (via ENS), and a live quote-vs-ordinary-swap simulation at one
 * pinned block. A flagged pool is dropped; the rest are ranked by simulated output.
 */

/** Where the pool list came from. */
export type PoolsSource = "ens" | "bundled";

/** One candidate v4 pool and its label (e.g. "no hook"). */
export type RoutePool = {
  label: string;
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
};

export type FindRouteInput = {
  tokenIn: string;
  tokenOut: string;
  /** Exact-input amount in raw token units (decimal string or whole number). */
  amount: string | number;
  /** "sepolia" (default) or "base". */
  chain?: "sepolia" | "base";
};

export type FindRouteDeps = {
  /** Tests only: replaces the `hookwatch.pools` ENS read. Null or throw = bundled copy. */
  readPools?: () => Promise<RoutePool[] | null>;
  /** Tests only: replaces the bundled `mcp/data/sepolia-pools.json` copy. */
  bundledPools?: RoutePool[];
  /** Tests only: replaces Hook Radar's recorded verdict for a hook. */
  checkHook?: (hook: Address) => Promise<{ status: HookStatus; ensName: string }>;
  /** Tests only: replaces the live quote-and-simulate step for one pool. */
  probe?: (
    chainId: number,
    leg: V4Leg,
    amountIn: bigint,
    block?: bigint,
  ) => Promise<ProbeStepResult>;
  /** Tests only: replaces the Base route lookup. */
  safeQuote?: typeof safeQuoteTool;
  safeQuoteDeps?: SafeQuoteDeps;
};

export const POOLS_NAME = "hookwatch.eth";
export const POOLS_TEXT_KEY = "hookwatch.pools";
const ZERO = "0x0000000000000000000000000000000000000000";

/** Read `hookwatch.pools` from Sepolia ENS. Null when missing, unreadable or malformed. */
export async function readEnsPools(): Promise<RoutePool[] | null> {
  const read = createEnsTextReader({
    rpcUrl: process.env.ENS_RPC_URL ?? process.env.RPC_URL ?? SEPOLIA_DEFAULTS.rpcUrl,
    warn: (message) => console.warn(`[hookwatch-mcp] ${message}`),
  });
  let raw: string | null;
  try {
    raw = await withTimeout(`Reading ${POOLS_TEXT_KEY}`, read(POOLS_NAME, POOLS_TEXT_KEY));
  } catch {
    return null;
  }
  return raw ? parsePools(raw) : null;
}

/** Parse the JSON array published as `hookwatch.pools`. Null when it is not a usable list. */
export function parsePools(raw: string): RoutePool[] | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const pools = parsePoolList(data);
  return pools.length > 0 ? pools : null;
}

/** Validate a decoded pool array, dropping entries that are not usable v4 pool keys. */
export function parsePoolList(data: unknown): RoutePool[] {
  if (!Array.isArray(data)) return [];
  const pools: RoutePool[] = [];
  for (const [index, entry] of data.entries()) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as Record<string, unknown>;
    const currency0 = asAddress(raw.currency0);
    const currency1 = asAddress(raw.currency1);
    const hooks = asAddress(raw.hooks);
    if (!currency0 || !currency1 || !hooks) continue;
    const fee = Number(raw.fee);
    const tickSpacing = Number(raw.tickSpacing);
    if (!Number.isInteger(fee) || fee < 0 || fee > 1_000_000) continue;
    if (!Number.isInteger(tickSpacing) || tickSpacing === 0) continue;
    const label =
      typeof raw.label === "string" && raw.label.trim() !== ""
        ? raw.label.trim()
        : `pool ${index + 1}`;
    pools.push({ label, currency0, currency1, fee, tickSpacing, hooks });
  }
  return pools;
}

let bundledCache: RoutePool[] | null = null;

/** The committed Sepolia pool list, used when the ENS record is not available. */
export function bundledPools(): RoutePool[] {
  if (!bundledCache) {
    const url = new URL("../data/sepolia-pools.json", import.meta.url);
    bundledCache = parsePoolList(JSON.parse(readFileSync(url, "utf8")));
  }
  return bundledCache;
}

function asAddress(value: unknown): Address | null {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) return null;
  return getAddress(value);
}

type Candidate = {
  label: string;
  hooks: Address;
  ensName: string | null;
  recorded: HookStatus;
  live: ProbeStepResult | null;
  verdict: LiveVerdict;
  expectedOut: bigint | null;
};

/** Record and live verdicts combined like safe_quote: any flag wins, then any clean. */
function combineVerdicts(recorded: HookStatus, live?: LiveVerdict): LiveVerdict {
  if (recorded === "flagged" || live === "flagged") return "flagged";
  if (recorded === "clean" || live === "clean") return "clean";
  return "unknown";
}

function findRouteAdvice(best: Candidate | null, candidates: Candidate[]): string {
  if (!best) {
    const flagged = candidates.filter((c) => c.verdict === "flagged");
    if (flagged.length > 0) {
      return "Do not swap: every known pool for this pair is flagged.";
    }
    return "No pool could be measured just now, so Hook Radar cannot pick one.";
  }
  if (best.verdict === "clean") {
    return `Swap through the ${best.label} pool: nothing in Hook Radar flags it and it pays the most of the known pools.`;
  }
  return (
    `The ${best.label} pool pays the most of the unflagged pools, but it is unverified: ` +
    "treat it as unknown, not safe."
  );
}

type QuoteJson = Record<string, unknown>;

async function baseRoute(
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  deps: FindRouteDeps,
): Promise<{ text: string; json: QuoteJson }> {
  const quote = deps.safeQuote ?? safeQuoteTool;
  const result = await quote(
    { tokenIn, tokenOut, amount: amountIn.toString(), chainId: BASE_CHAIN_ID },
    deps.safeQuoteDeps,
  );
  if (result.json.enabled === false) {
    return {
      text: [
        "find_route on Base needs the Uniswap Trading API, and this server has no Uniswap API key, so it cannot pick a pool.",
        "Set UNISWAP_API_KEY to enable Base routing, or use find_route on Sepolia (no key needed).",
      ].join("\n"),
      json: {
        chain: "base",
        chainId: BASE_CHAIN_ID,
        tokenIn,
        tokenOut,
        amountIn: amountIn.toString(),
        poolsSource: "uniswap-trading-api",
        enabled: false,
        best: null,
        candidates: [],
        reason: result.json.reason,
        advice: "No route: the server has no Uniswap API key.",
      },
    };
  }

  const hooks = (result.json.hooks as Array<Record<string, unknown>> | undefined) ?? [];
  const candidates = hooks.map((hook) => ({
    label: hook.source === "no-hook" ? "no hook" : `hook ${short(String(hook.hook))}`,
    hooks: hook.hook,
    ensName: null,
    recorded: hook.verdict,
    live: hook.live ?? null,
    verdict: hook.verdict,
  }));
  const route = result.json.route ? String(result.json.route) : "Uniswap Trading API route";
  const json: QuoteJson = {
    chain: "base",
    chainId: BASE_CHAIN_ID,
    tokenIn,
    tokenOut,
    amountIn: amountIn.toString(),
    poolsSource: "uniswap-trading-api",
    best: {
      label: route,
      hooks: hooks.map((hook) => hook.hook),
      ensName: null,
      expectedOut: String(result.json.amountOut),
      verdict: result.json.overall,
    },
    candidates,
    advice: result.json.advice,
    quote: result.json,
  };
  const text = [
    `Best pool: ${route}, expected out ${result.json.amountOut}.`,
    ...candidates
      .filter((c) => c.verdict === "flagged")
      .map((c) => `Skipped: ${c.label} — flagged.`),
    `Advice: ${result.json.advice}`,
    "Uniswap's Trading API picked the route; Hook Radar checked every hook on it.",
    LIVE_CAVEAT,
  ].join("\n");
  return { text, json };
}

/** Find the safest pool for a swap pair, without needing a hook address. */
export async function findRouteTool(
  input: FindRouteInput,
  deps: FindRouteDeps = {},
): Promise<{ text: string; json: QuoteJson }> {
  const tokenIn = parseAddress(input.tokenIn, "tokenIn");
  const tokenOut = parseAddress(input.tokenOut, "tokenOut");
  if (tokenIn.toLowerCase() === tokenOut.toLowerCase()) {
    throw new UserInputError("tokenIn and tokenOut must be different tokens.");
  }
  const amountIn = parseAmount(input.amount);
  const chain = input.chain ?? "sepolia";
  if (chain !== "sepolia" && chain !== "base") {
    throw new UserInputError('chain must be "sepolia" or "base".');
  }
  if (chain === "base") return baseRoute(tokenIn, tokenOut, amountIn, deps);

  const read = deps.readPools ?? readEnsPools;
  let ensPools: RoutePool[] | null = null;
  try {
    ensPools = await read();
  } catch {
    ensPools = null;
  }
  const fromEns = ensPools != null && ensPools.length > 0;
  const pools = fromEns ? (ensPools as RoutePool[]) : (deps.bundledPools ?? bundledPools());
  const poolsSource: PoolsSource = fromEns ? "ens" : "bundled";

  const pair = new Set([tokenIn.toLowerCase(), tokenOut.toLowerCase()]);
  const matched = pools.filter(
    (pool) => pair.has(pool.currency0.toLowerCase()) && pair.has(pool.currency1.toLowerCase()),
  );
  if (matched.length === 0) {
    throw new UserInputError(
      `No known Sepolia pool trades ${tokenIn} for ${tokenOut}. ` +
        (poolsSource === "ens"
          ? `Add it to the ${POOLS_TEXT_KEY} record on ${POOLS_NAME}.`
          : "Hook Radar's bundled pool list has no pool for that pair."),
    );
  }

  const record = deps.checkHook ?? ((hook: Address) => checkHook(hook, { namespace: hooksNamespace() }));
  const probe =
    deps.probe ??
    ((chainId: number, leg: V4Leg, amount: bigint, block?: bigint) =>
      probeStep(chainId, leg, amount, { block }));

  const candidates: Candidate[] = [];
  // Pin every candidate to the same block so the ranking compares like with like.
  let pinned: bigint | undefined;
  for (const pool of matched) {
    const hooked = pool.hooks.toLowerCase() !== ZERO;
    let recorded: HookStatus = "clean";
    let ensName: string | null = hooked ? hookEnsName(pool.hooks) : null;
    if (hooked) {
      try {
        const check = await withTimeout(
          `Reading Hook Radar record for ${pool.hooks}`,
          record(pool.hooks),
        );
        recorded = check.status;
        ensName = check.ensName || ensName;
      } catch (error) {
        recorded = "unknown";
        console.warn(
          `[hookwatch-mcp] find_route could not read the record for ${pool.hooks}: ${firstLine(error)}`,
        );
      }
    }

    let live: ProbeStepResult | null = null;
    try {
      const leg: V4Leg = {
        tokenIn,
        tokenOut,
        fee: pool.fee,
        tickSpacing: pool.tickSpacing,
        hooks: pool.hooks,
      };
      live = await probe(SEPOLIA_CHAIN_ID, leg, amountIn, pinned);
      if (pinned === undefined && live.block !== "-") pinned = BigInt(live.block);
    } catch (error) {
      live = {
        block: pinned?.toString() ?? "-",
        amountIn: amountIn.toString(),
        verdict: "unknown",
        reason: firstLine(error),
      };
    }

    candidates.push({
      label: pool.label,
      hooks: pool.hooks,
      ensName,
      recorded,
      live,
      verdict: combineVerdicts(recorded, live.verdict),
      expectedOut: live.simulated !== undefined ? BigInt(live.simulated) : null,
    });
  }

  const safe = candidates
    .filter((c) => c.verdict !== "flagged" && c.expectedOut !== null)
    .sort((a, b) => (b.expectedOut! > a.expectedOut! ? 1 : b.expectedOut! < a.expectedOut! ? -1 : 0));
  const best = safe[0] ?? null;
  const skipped = candidates.filter((c) => c.verdict === "flagged");
  const advice = findRouteAdvice(best, candidates);

  const json: QuoteJson = {
    chain: "sepolia",
    chainId: SEPOLIA_CHAIN_ID,
    tokenIn,
    tokenOut,
    amountIn: amountIn.toString(),
    poolsSource,
    best: best
      ? {
          label: best.label,
          hooks: best.hooks,
          ensName: best.ensName,
          expectedOut: best.expectedOut!.toString(),
          verdict: best.verdict,
          gapBps: best.live?.gapBps ?? null,
        }
      : null,
    candidates: candidates.map((c) => ({
      label: c.label,
      hooks: c.hooks,
      ensName: c.ensName,
      recorded: c.recorded,
      live: c.live
        ? {
            verdict: c.live.verdict,
            quoted: c.live.quoted ?? null,
            simulated: c.live.simulated ?? null,
            gapBps: c.live.gapBps ?? null,
            reason: c.live.reason,
            block: c.live.block,
          }
        : null,
      verdict: c.verdict,
      expectedOut: c.expectedOut?.toString() ?? null,
    })),
    advice,
    liveCaveat: LIVE_CAVEAT,
  };

  const bestLine = best
    ? `Best pool: ${best.label}${best.ensName ? ` (${best.ensName})` : ""}, expected out ${best.expectedOut}.`
    : "Best pool: none (no pool could be measured).";
  const sourceLine =
    poolsSource === "ens"
      ? `Pool list: ${POOLS_TEXT_KEY} on ${POOLS_NAME}.`
      : "Pool list: Hook Radar's bundled Sepolia copy.";
  const text = [
    bestLine,
    sourceLine,
    ...skipped.map(
      (c) =>
        `Skipped: ${c.label} — flagged (` +
        (c.live?.verdict === "flagged" ? c.live.reason : "shortfall on record") +
        ").",
    ),
    `Advice: ${advice}`,
    `Live check: ${LIVE_CAVEAT}`,
  ].join("\n");

  return { text, json };
}
