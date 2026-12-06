import { readFileSync } from "node:fs";
import { getAddress, isAddress, parseUnits, type Address } from "viem";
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
  defaultReputationReader,
  readReputation,
  reputationSummary,
  type HookReputation,
} from "./reputation.js";
import {
  loadRegistry,
  sanitizeRegistryText,
  DYNAMIC_FEE_FLAG,
  type RegistrySnapshot,
} from "./registry.js";
import {
  LIVE_CAVEAT,
  UserInputError,
  firstLine,
  parseAmount,
  safeQuoteTool,
  short,
  withTimeout,
  withTimeoutMs,
  type SafeQuoteDeps,
} from "./tools.js";
import { DEMO_DECIMALS, resolveToken } from "./tokens.js";

/**
 * `find_route`: pick the safest pool for a swap pair without knowing a hook address.
 *
 * Candidate pools are the union of the `hookwatch.pools` text record on `hookwatch.eth`
 * (Sepolia), the HookRegistry's `poolsOf` list for every registered hook (when deployed),
 * and the bundled `mcp/data/sepolia-pools.json` copy when the record is missing or
 * unreadable. Every candidate is checked twice: Hook Radar's recorded reputation for its
 * hook (via ENS), and a live quote-vs-ordinary-swap simulation at one pinned block.
 * Flagged pools are always dropped. The rest are ranked in safety tiers: hooks with a
 * clean recorded history (and a clean live check) beat hooks with no record that only
 * passed the live check. Within the highest non-empty tier, the best payout wins.
 */

/** Which pool sources answered, joined with "+" (e.g. "ens+registry"). */
export type PoolsSource = "ens" | "bundled" | "registry" | "ens+registry" | "bundled+registry";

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
  /** Tests only: replaces the ENS reputation read (the five hookwatch.* records). */
  reputation?: (hook: Address) => Promise<HookReputation | null>;
  /** Tests only: replaces the HookRegistry read. */
  registry?: () => Promise<RegistrySnapshot>;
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
  /** Tests only: overall time budget for the Sepolia checks. */
  budgetMs?: number;
};

export const POOLS_NAME = "hookwatch.eth";
export const POOLS_TEXT_KEY = "hookwatch.pools";
const ZERO = "0x0000000000000000000000000000000000000000";
/** Above this a symbol amount is already raw units, not a whole-token count. */
const WHOLE_TOKEN_LIMIT = 1_000_000_000n;

/**
 * `find_route` amount with a token symbol: "1" and "0.5" are whole tokens (×1e18), while a
 * large integer is already raw units. Without a symbol the amount is always raw, as before.
 */
export function parseSymbolAmount(value: string | number, symbolsUsed: boolean): bigint {
  if (!symbolsUsed) return parseAmount(value);
  const raw = typeof value === "number" ? String(value) : String(value ?? "").trim();
  if (/^\d+(\.\d{1,18})?$/.test(raw)) {
    const whole = raw.split(".")[0] ?? "0";
    if (BigInt(whole) < WHOLE_TOKEN_LIMIT) {
      const amount = parseUnits(raw, DEMO_DECIMALS);
      if (amount <= 0n) throw new UserInputError("amount must be greater than 0.");
      return amount;
    }
  }
  return parseAmount(value);
}
/** One overall time budget for the Sepolia checks, so registry spam cannot stall it. */
const FIND_ROUTE_BUDGET_MS = (() => {
  const value = Number(process.env.MCP_FIND_ROUTE_MS);
  return Number.isFinite(value) && value > 0 ? value : 25_000;
})();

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
    if (!Number.isInteger(fee) || fee < 0 || (fee > 1_000_000 && fee !== DYNAMIC_FEE_FLAG)) continue;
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

type Tier = "recorded" | "live-only";

/** A candidate's combined verdict: `live-clean` is not `clean` and never ranks as proven. */
type CandidateVerdict = "flagged" | "clean" | "live-clean" | "unknown";

type Candidate = {
  label: string;
  /** The full v4 pool key, so callers (prepare_swap) can build calldata without re-reading pools. */
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
  ensName: string | null;
  recorded: HookStatus;
  /** True when Hook Radar's record could not be read: the hook is not ranked. */
  recordReadFailed: boolean;
  reputation: HookReputation | null;
  live: ProbeStepResult | null;
  verdict: CandidateVerdict;
  expectedOut: bigint | null;
  tier: Tier | null;
};

/** Two recorded verdicts combined like safe_quote: any flag wins, then any clean. */
function combineRecorded(recorded: HookStatus, other: HookStatus): HookStatus {
  if (recorded === "flagged" || other === "flagged") return "flagged";
  if (recorded === "clean" || other === "clean") return "clean";
  return "unknown";
}

/** Record and live verdicts combined: any flag wins, a record beats live-only, then live. */
function combineVerdicts(recorded: HookStatus, live?: LiveVerdict): CandidateVerdict {
  if (recorded === "flagged" || live === "flagged") return "flagged";
  if (recorded === "clean") return "clean";
  if (live === "clean") return "live-clean";
  return "unknown";
}

/**
 * Safety tier for one measured pool. Flagged pools and unreadable records are excluded.
 *
 * - `recorded`: no hook at all, or a hook with a clean recorded history
 *   (cleanTrades > 0, no shortfalls) that also passed the live check.
 * - `live-only`: a hook with no record (0 clean trades, 0 shortfalls) that passed
 *   one live check. It is promising, not proven.
 * - `null`: cannot be ranked safely (flagged, record unreadable, or no clean live check).
 */
function candidateTier(candidate: Candidate): Tier | null {
  if (candidate.recordReadFailed) return null;
  if (candidate.verdict === "flagged" || candidate.expectedOut === null) return null;
  if (candidate.live?.verdict !== "clean") return null;
  if (candidate.hooks.toLowerCase() === ZERO) return "recorded";
  const reputation = candidate.reputation;
  if (reputation && reputation.cleanTrades > 0 && reputation.shortfalls === 0) return "recorded";
  if (
    reputation
      ? reputation.cleanTrades === 0 && reputation.shortfalls === 0
      : candidate.recorded === "unknown"
  ) {
    return "live-only";
  }
  return null;
}

const LIVE_ONLY_CAVEAT = "no Hook Radar record yet; passed one live check only";

function findRouteAdvice(best: Candidate | null, candidates: Candidate[]): string {
  if (!best) {
    const flagged = candidates.filter((c) => c.verdict === "flagged");
    if (flagged.length > 0) {
      if (flagged.length === candidates.length) {
        return "Do not swap: every known pool for this pair is flagged.";
      }
      return "No pool could be ranked safely just now, so Hook Radar cannot pick one.";
    }
    const unreadable = candidates.filter((c) => c.recordReadFailed);
    if (unreadable.length > 0) {
      const labels = unreadable.map((c) => c.label).join(", ");
      return `Hook Radar could not read its record for ${labels}, so it cannot rank that pool. Try again shortly.`;
    }
    return "No pool could be measured just now, so Hook Radar cannot pick one.";
  }
  if (best.tier === "live-only") {
    return `Swap through the ${best.label} pool: ${LIVE_ONLY_CAVEAT}. It pays the most of the live-clean pools.`;
  }
  return `Swap through the ${best.label} pool: nothing in Hook Radar flags it and it pays the most of the known pools.`;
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
  const overall = String(result.json.overall ?? "unverified");
  const advice = result.json.advice
    ? String(result.json.advice)
    : overall === "clean"
      ? "No hook in this route has a shortfall on record."
      : "Route not verified.";
  const flagged = candidates.filter((c) => c.verdict === "flagged");
  const recommended = overall === "clean";
  const json: QuoteJson = {
    chain: "base",
    chainId: BASE_CHAIN_ID,
    tokenIn,
    tokenOut,
    amountIn: amountIn.toString(),
    poolsSource: "uniswap-trading-api",
    overall,
    best: recommended
      ? {
          label: route,
          hooks: hooks.map((hook) => hook.hook),
          ensName: null,
          expectedOut: String(result.json.amountOut),
          verdict: overall,
        }
      : null,
    candidates,
    advice,
    quote: result.json,
  };
  const routeLine = recommended
    ? `Best pool: ${route}, expected out ${result.json.amountOut}.`
    : overall === "flagged"
      ? `Uniswap's best route quotes ${result.json.amountOut} out but goes through ` +
        `${flagged.length === 1 ? "flagged hook" : "flagged hooks"} ` +
        `${flagged.map((c) => short(String(c.hooks))).join(", ")}; do not take it.`
      : `Uniswap's best route quotes ${result.json.amountOut} out but could not be verified, ` +
        "so Hook Radar cannot recommend it.";
  const text = [
    routeLine,
    `Advice: ${advice}`,
    "Uniswap's Trading API picked the route; Hook Radar checked every hook on it.",
    // Only mention the simulation when a live check actually ran on this route.
    ...(result.json.liveCaveat ? [LIVE_CAVEAT] : []),
  ].join("\n");
  return { text, json };
}

/** Canonical identity of a v4 pool key, for deduping the ENS and registry lists. */
function poolKeyId(pool: RoutePool): string {
  return (
    [pool.currency0, pool.currency1, pool.hooks].map((value) => value.toLowerCase()).join(":") +
    `:${pool.fee}:${pool.tickSpacing}`
  );
}

/** First pool for each key wins; later duplicates keep their own label but are dropped. */
export function dedupePools(pools: RoutePool[]): RoutePool[] {
  const seen = new Set<string>();
  return pools.filter((pool) => {
    const key = poolKeyId(pool);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Every `poolsOf(hook)` entry, labelled with the registry name of its hook.
 *
 * The name is registrant-supplied text: it is always quoted and prefixed with
 * `registry:`, so it can never stand in for the "no hook" label or read as a
 * Hook Radar statement. Quotes and backticks inside it are already flattened to
 * single quotes by `sanitizeRegistryText`; sanitising again here keeps a caller-built
 * snapshot (tests, an older cache) from closing the label early.
 */
export function registryRoutePools(snapshot: RegistrySnapshot): RoutePool[] {
  const pools: RoutePool[] = [];
  for (const entry of snapshot.entries) {
    const name = sanitizeRegistryText(entry.name || "unnamed hook", 32);
    const label = `registry: "${name}" (${short(entry.hook)})`;
    for (const key of snapshot.pools.get(entry.hook.toLowerCase()) ?? []) {
      pools.push({ label, ...key });
    }
  }
  return pools;
}

type RecordedHook = {
  status: HookStatus;
  ensName: string;
  reputation: HookReputation | null;
  /** True when every record source failed: the hook's record is unreadable, not absent. */
  failed: boolean;
};

/**
 * Recorded verdict plus the five ENS reputation records for one hook.
 *
 * Injected deps win (tests). By default the ENS reputation is authoritative; when
 * it cannot be read, the SDK's ENS+on-chain check fills in so a failed name lookup
 * never turns a known shortfall into "unknown". If both fail, the answer is marked
 * unreadable rather than "no record".
 */
async function recordedHook(
  hook: Address,
  deps: FindRouteDeps,
  reader: ReturnType<typeof defaultReputationReader> | null,
): Promise<RecordedHook> {
  const injectedReputation = Boolean(deps.reputation);
  let reputation: HookReputation | null = null;
  let reputationFailed = false;
  try {
    if (deps.reputation) reputation = await deps.reputation(hook);
    else if (reader) reputation = await readReputation(hook, reader);
  } catch {
    reputation = null;
    reputationFailed = true;
  }

  let status: HookStatus = reputation?.status ?? "unknown";
  let ensName = hookEnsName(hook);
  let checked = false;
  let checkFailed = false;

  if (deps.checkHook) {
    try {
      const check = await deps.checkHook(hook);
      status = combineRecorded(status, check.status);
      ensName = check.ensName || ensName;
      checked = true;
    } catch {
      checkFailed = true;
    }
  } else if (!reputation && !injectedReputation) {
    try {
      const check = await checkHook(hook, { namespace: hooksNamespace() });
      status = check.status;
      ensName = check.ensName || ensName;
      reputation = {
        status: check.status,
        cleanTrades: check.cleanTrades,
        shortfalls: check.shortfalls,
        worstGapBps: check.worstGapBps,
        lastProof: check.lastProof,
      };
      checked = true;
    } catch {
      checkFailed = true;
    }
  }

  return {
    status,
    ensName,
    reputation,
    failed: !reputation && !checked && (reputationFailed || checkFailed),
  };
}

/** Find the safest pool for a swap pair, without needing a hook address. */
export async function findRouteTool(
  input: FindRouteInput,
  deps: FindRouteDeps = {},
): Promise<{ text: string; json: QuoteJson }> {
  const chain = input.chain ?? "sepolia";
  if (chain !== "sepolia" && chain !== "base") {
    throw new UserInputError('chain must be "sepolia" or "base".');
  }
  // The demo tokens live on Sepolia, so its tools accept hwETH / hwUSD as well as addresses.
  const allowSymbols = chain === "sepolia";
  const inSide = resolveToken(input.tokenIn, "tokenIn", allowSymbols);
  const outSide = resolveToken(input.tokenOut, "tokenOut", allowSymbols);
  const tokenIn = inSide.address;
  const tokenOut = outSide.address;
  if (tokenIn.toLowerCase() === tokenOut.toLowerCase()) {
    throw new UserInputError("tokenIn and tokenOut must be different tokens.");
  }
  const amountIn = parseSymbolAmount(input.amount, inSide.fromSymbol || outSide.fromSymbol);
  if (chain === "base") return baseRoute(tokenIn, tokenOut, amountIn, deps);

  const deadline = Date.now() + (deps.budgetMs ?? FIND_ROUTE_BUDGET_MS);
  const budget = <T,>(label: string, promise: Promise<T>): Promise<T> => {
    const ms = deadline - Date.now();
    if (ms <= 0) {
      return Promise.reject(new Error(`${label} timed out: find_route time budget ran out`));
    }
    return withTimeoutMs(label, promise, ms);
  };

  const read = deps.readPools ?? readEnsPools;
  let ensPools: RoutePool[] | null = null;
  try {
    ensPools = await budget(`Reading ${POOLS_TEXT_KEY}`, read());
  } catch {
    ensPools = null;
  }
  const fromEns = ensPools != null && ensPools.length > 0;

  const sources: string[] = [];
  const allPools: RoutePool[] = [];
  if (fromEns) {
    allPools.push(...(ensPools as RoutePool[]));
    sources.push("ens");
  } else {
    allPools.push(...(deps.bundledPools ?? bundledPools()));
    sources.push("bundled");
  }

  let snapshot: RegistrySnapshot | null = null;
  try {
    snapshot = await budget("Reading the HookRegistry", (deps.registry ?? loadRegistry)());
  } catch {
    snapshot = null;
  }
  if (snapshot?.deployed && !snapshot.error) {
    allPools.push(...registryRoutePools(snapshot));
    sources.push("registry");
  }
  const registryHooks = snapshot?.deployed ? (snapshot.total ?? snapshot.entries.length) : 0;
  const pools = dedupePools(allPools);
  const poolsSource = sources.join("+") as PoolsSource;
  const poolsSources = [...sources];

  const pair = new Set([tokenIn.toLowerCase(), tokenOut.toLowerCase()]);
  const matched = pools.filter(
    (pool) => pair.has(pool.currency0.toLowerCase()) && pair.has(pool.currency1.toLowerCase()),
  );
  if (matched.length === 0) {
    throw new UserInputError(
      `No known Sepolia pool trades ${tokenIn} for ${tokenOut}. ` +
        (fromEns
          ? `Add it to the ${POOLS_TEXT_KEY} record on ${POOLS_NAME}.`
          : sources.includes("registry")
            ? "Neither Hook Radar's bundled list nor the HookRegistry has a pool for that pair."
            : "Hook Radar's bundled pool list has no pool for that pair."),
    );
  }

  const probe =
    deps.probe ??
    ((chainId: number, leg: V4Leg, amount: bigint, block?: bigint) =>
      probeStep(chainId, leg, amount, { block }));
  // One shared ENS reader for every candidate: five text reads per hook.
  const reputationReader =
    deps.reputation || deps.checkHook ? null : defaultReputationReader();

  const candidates: Candidate[] = [];
  // Pin every candidate to the same block so the ranking compares like with like.
  let pinned: bigint | undefined;
  for (const pool of matched) {
    const hooked = pool.hooks.toLowerCase() !== ZERO;
    let recorded: HookStatus = "clean";
    let ensName: string | null = hooked ? hookEnsName(pool.hooks) : null;
    let reputation: HookReputation | null = null;
    let recordReadFailed = false;
    if (hooked) {
      try {
        const record = await budget(
          `Reading Hook Radar record for ${pool.hooks}`,
          recordedHook(pool.hooks, deps, reputationReader),
        );
        recorded = record.status;
        ensName = record.ensName || ensName;
        reputation = record.reputation;
        recordReadFailed = record.failed;
      } catch (error) {
        recorded = "unknown";
        recordReadFailed = true;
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
      live = await budget(`Simulating a swap in the ${pool.label} pool`, probe(SEPOLIA_CHAIN_ID, leg, amountIn, pinned));
      if (pinned === undefined && live.block !== "-") pinned = BigInt(live.block);
    } catch (error) {
      live = {
        block: pinned?.toString() ?? "-",
        amountIn: amountIn.toString(),
        verdict: "unknown",
        reason: firstLine(error),
      };
    }

    const candidate: Candidate = {
      label: pool.label,
      currency0: pool.currency0,
      currency1: pool.currency1,
      fee: pool.fee,
      tickSpacing: pool.tickSpacing,
      hooks: pool.hooks,
      ensName,
      recorded,
      recordReadFailed,
      reputation,
      live,
      verdict: combineVerdicts(recorded, live.verdict),
      expectedOut: live.simulated !== undefined ? BigInt(live.simulated) : null,
      tier: null,
    };
    candidate.tier = candidateTier(candidate);
    candidates.push(candidate);
  }

  const byTier = (tier: Tier) =>
    candidates
      .filter((c) => c.tier === tier && c.expectedOut !== null)
      .sort((a, b) => (b.expectedOut! > a.expectedOut! ? 1 : b.expectedOut! < a.expectedOut! ? -1 : 0));
  const best = byTier("recorded")[0] ?? byTier("live-only")[0] ?? null;
  const skipped = candidates.filter((c) => c.verdict === "flagged");
  const advice = findRouteAdvice(best, candidates);

  const json: QuoteJson = {
    chain: "sepolia",
    chainId: SEPOLIA_CHAIN_ID,
    tokenIn,
    tokenOut,
    amountIn: amountIn.toString(),
    poolsSource,
    poolsSources,
    best: best
      ? {
          label: best.label,
          hooks: best.hooks,
          pool: {
            currency0: best.currency0,
            currency1: best.currency1,
            fee: best.fee,
            tickSpacing: best.tickSpacing,
            hooks: best.hooks,
          },
          ensName: best.ensName,
          expectedOut: best.expectedOut!.toString(),
          verdict: best.verdict,
          tier: best.tier,
          reputation: best.reputation,
          gapBps: best.live?.gapBps ?? null,
        }
      : null,
    candidates: candidates.map((c) => ({
      label: c.label,
      hooks: c.hooks,
      ensName: c.ensName,
      recorded: c.recorded,
      recordReadFailed: c.recordReadFailed,
      reputation: c.reputation,
      tier: c.tier,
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
    : "Best pool: none (no pool could be ranked safely).";
  const sourceParts: string[] = [
    sources.includes("ens")
      ? `${POOLS_TEXT_KEY} on ${POOLS_NAME}`
      : "Hook Radar's bundled Sepolia copy",
  ];
  if (sources.includes("registry")) {
    sourceParts.push(`the HookRegistry (${registryHooks} hook(s))`);
  }
  const sourceLine = `Pool list: ${sourceParts.join(" + ")}.`;
  const reputationLines = candidates
    .filter((c) => c.reputation !== null && c.hooks.toLowerCase() !== ZERO)
    .map((c) => `Record (${c.label}): ${reputationSummary(c.reputation!)}.`);
  const unreadableLines = candidates
    .filter((c) => c.recordReadFailed)
    .map((c) => `Record unreadable: ${c.label} (${c.hooks}) — not ranked.`);
  const text = [
    bestLine,
    sourceLine,
    ...reputationLines,
    ...unreadableLines,
    ...(best?.tier === "live-only" ? [`Note: ${LIVE_ONLY_CAVEAT}.`] : []),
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
