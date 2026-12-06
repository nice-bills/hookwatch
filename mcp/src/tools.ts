import { getAddress, type Address, type Hex } from "viem";
import { normalize } from "viem/ens";
import {
  SEPOLIA_CHAIN_ID,
  SEPOLIA_DEFAULTS,
  checkHook,
  createRpcClient,
  defaultHookWatch,
  getProof,
  hookEnsName,
  hookFromEnsName,
  hooksNamespace,
  hookWatchAbi,
  listProofs,
  type HookCheck,
  type ShortfallProof,
} from "@hookwatch/sdk";
import {
  BASE_CAVEAT,
  BASE_CHAIN_ID,
  BASE_CHAIN_LABEL,
  BASE_EXPLORER,
  baseScanMeta,
  baseVerdict,
  lookupBaseHook,
  type BaseScanHook,
  type PoolStatus,
} from "./base-scan.js";
import { UserInputError } from "./errors.js";
import { canChangeSwapAmounts, probeRoute, type LiveProbe, type V4Leg } from "./probe.js";
import {
  readReputation,
  reputationSummary,
  type HookReputation,
} from "./reputation.js";
import { DEMO_TOKEN_LIST, resolveToken } from "./tokens.js";
import {
  checkUniswapRoute,
  type RouteHookVerdict,
  type TradingApiRoute,
} from "./uniswap.js";

export { UserInputError } from "./errors.js";

const EXPLORER = "https://sepolia.etherscan.io";
const RPC_TIMEOUT_MS = Number(process.env.MCP_RPC_TIMEOUT_MS ?? 20_000);
const DEFAULT_TRADING_API = "https://trade-api.gateway.uniswap.org/v1";
const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";
export const LIVE_CAVEAT =
  "For each hooked step, Hook Radar asked Uniswap's V4Quoter for a quote and simulated the same swap " +
  "as an ordinary caller at the same block, then compared the two. It is a simulation, not the " +
  "on-chain ShortfallProof: a hook that detects simulation itself could still pass.";
const SEPOLIA_CHAIN_LABEL = "Ethereum Sepolia (on-chain proof)";

export type LatestProof = {
  id: number;
  txHash: Hex | null;
  txUrl: string | null;
  blockNumber: number;
  blockUrl: string;
  quoted: string;
  settled: string;
  paidPct: string;
  gapBps: number;
  gapPct: string;
};

export type HookVerdict = {
  hook: Address;
  ensName: string;
  chain: typeof SEPOLIA_CHAIN_LABEL;
  verdict: HookCheck["status"];
  meaning: string;
  advice: string;
  chainId: number;
  cleanTrades: number;
  shortfalls: number;
  worstGapBps: number;
  source: HookCheck["source"];
  latestProof: LatestProof | null;
  /** The five `hookwatch.*` ENS text records, when ENS answered. */
  reputation: HookReputation | null;
  /** Present on `unknown` answers: whether the permission bits allow changing swap amounts. */
  canChangeSwapAmounts?: boolean;
  links: { ens: string; hook: string; router: string };
};

/** A pool-level answer from the committed Base scan (replay evidence, not proof). */
export type BaseHookVerdict = {
  hook: Address;
  ensName: string;
  chain: typeof BASE_CHAIN_LABEL;
  chainId: typeof BASE_CHAIN_ID;
  verdict: HookCheck["status"];
  /** What the PoolManager itself paid in the replayed swap window. */
  poolStatus: PoolStatus;
  /** What the final user received in the replayed swap window (context only). */
  userStatus: BaseScanHook["status"];
  meaning: string;
  advice: string;
  swapsChecked: number;
  caveat: string;
  /** Present on `unknown` answers: whether the permission bits allow changing swap amounts. */
  canChangeSwapAmounts?: boolean;
  scan: {
    blockRange: { from: number; to: number; blocks: number };
    generatedAt: string;
    headline: string;
  };
  links: { hook: string };
};

/** `auto` checks Sepolia first and falls back to the Base scan when unknown. */
export type HookChain = "auto" | "sepolia" | "base";

export type CheckHookDeps = {
  /** Override the Sepolia read (tests). */
  checkSepolia?: (hook: Address) => Promise<HookCheck>;
  /** Override the Base scan lookup (tests). */
  lookupBase?: (hook: Address) => BaseScanHook | null;
  /** Override the five ENS `hookwatch.*` text records (tests). */
  readReputation?: (hook: Address) => Promise<HookReputation | null>;
};


/** Accept a 0x address or a `<hex>.hooks.hookwatch.eth` name. */
export function resolveHookInput(input: string): { address: Address; ensName: string } {
  const raw = String(input ?? "").trim();
  if (raw === "") throw new UserInputError("Pass a hook address (0x…) or a Hook Radar ENS name.");

  if (/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    const address = getAddress(raw);
    return { address, ensName: hookEnsName(address) };
  }

  if (raw.toLowerCase().endsWith(".eth")) {
    let name: string;
    try {
      name = normalize(raw);
    } catch {
      throw new UserInputError(`"${input}" is not a valid ENS name.`);
    }
    let fromName: Address | null = null;
    try {
      fromName = hookFromEnsName(name);
    } catch {
      fromName = null;
    }
    if (!fromName) {
      throw new UserInputError(
        `"${input}" is not a Hook Radar hook name. Hook names look like ` +
          `<40-hex-hook-address>.${SEPOLIA_DEFAULTS.namespace}, e.g. ` +
          `191339c561f3cd9e05e71c235859467f3d544044.${SEPOLIA_DEFAULTS.namespace}.`,
      );
    }
    return { address: fromName, ensName: hookEnsName(fromName) };
  }

  if (raw.startsWith("0x")) {
    throw new UserInputError(
      `"${input}" is not a valid address: expected 0x followed by 40 hex characters.`,
    );
  }
  throw new UserInputError(
    `"${input}" is neither an address nor an ENS name. Pass 0x… (20 bytes) or ` +
      `<hex>.${SEPOLIA_DEFAULTS.namespace}.`,
  );
}

export async function withTimeoutMs<T>(
  label: string,
  promise: Promise<T>,
  ms: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${Math.max(0, Math.round(ms / 1000))}s`)),
      ms,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function withTimeout<T>(label: string, promise: Promise<T>): Promise<T> {
  return withTimeoutMs(label, promise, RPC_TIMEOUT_MS);
}

/** Tx hash that recorded `proofId`, read from the ShortfallRecorded log. Best effort. */
async function proofTxHash(proofId: number, blockNumber: number): Promise<Hex | null> {
  try {
    const client = createRpcClient();
    const logs = await withTimeout(
      "Etherscan log lookup",
      client.getLogs({
        address: defaultHookWatch(),
        abi: hookWatchAbi,
        eventName: "ShortfallRecorded",
        args: { proofId: BigInt(proofId) },
        fromBlock: BigInt(blockNumber),
        toBlock: BigInt(blockNumber),
      } as never),
    );
    const tx = (logs as unknown as { transactionHash?: Hex }[])[0]?.transactionHash;
    return tx ?? null;
  } catch {
    return null;
  }
}

/** part/whole as a percentage with 2 decimals, e.g. 82.01. */
function pct(part: bigint, whole: bigint): string {
  if (whole === 0n) return "n/a";
  return (Number((part * 10_000n) / whole) / 100).toFixed(2);
}

function toLatestProof(proof: ShortfallProof, txHash: Hex | null): LatestProof {
  return {
    id: proof.proofId,
    txHash,
    txUrl: txHash ? `${EXPLORER}/tx/${txHash}` : null,
    blockNumber: proof.blockNumber,
    blockUrl: `${EXPLORER}/block/${proof.blockNumber}`,
    quoted: proof.quoted.toString(),
    settled: proof.settled.toString(),
    paidPct: pct(proof.settled, proof.quoted),
    gapBps: proof.gapBps,
    gapPct: (proof.gapBps / 100).toFixed(2),
  };
}

const MEANING: Record<HookCheck["status"], string> = {
  flagged:
    "Hook Radar proved on-chain that this hook settled a swap for less than its own quote at the same state.",
  clean:
    "Every swap Hook Radar has guarded through this hook paid at least its own quote.",
  unknown:
    "Hook Radar has no record for this hook, so nothing is proven either way.",
};

const ADVICE: Record<HookCheck["status"], string> = {
  flagged: "Do not swap through this hook.",
  clean:
    "No shortfall on record. That is history, not a guarantee: a clean hook can still misbehave later.",
  unknown:
    "No evidence either way. Treat it as unverified and prefer a hook with a record, or avoid it.",
};

/** One line for an `unknown` answer: can this hook change what a swap pays? */
function canChangeLine(hook: Address): string {
  return canChangeSwapAmounts(hook)
    ? "This hook's permission bits let it return deltas, so it can take a cut directly; run safe_quote on a route through it for a live check."
    : "This hook's permission bits do not let it return deltas (it cannot take a cut directly), but a beforeSwap hook can still change the fee or move the price.";
}

/** Tool 1: verdict for one hook (Sepolia on-chain proof, or Base replay data). */
export function checkHookTool(hookInput: string): Promise<{ text: string; json: HookVerdict }>;
export function checkHookTool(
  hookInput: string,
  options: { chain: "base"; deps?: CheckHookDeps },
): Promise<{ text: string; json: BaseHookVerdict }>;
export function checkHookTool(
  hookInput: string,
  options: { chain: "sepolia"; deps?: CheckHookDeps },
): Promise<{ text: string; json: HookVerdict }>;
export function checkHookTool(
  hookInput: string,
  options: { chain: "auto"; deps?: CheckHookDeps },
): Promise<{ text: string; json: HookVerdict | BaseHookVerdict }>;
export function checkHookTool(
  hookInput: string,
  options: { chain?: HookChain; deps?: CheckHookDeps },
): Promise<{ text: string; json: HookVerdict | BaseHookVerdict }>;
export async function checkHookTool(
  hookInput: string,
  options: { chain?: HookChain; deps?: CheckHookDeps } = {},
): Promise<{ text: string; json: HookVerdict | BaseHookVerdict }> {
  const { address, ensName } = resolveHookInput(hookInput);
  const chain = options.chain ?? "auto";
  const deps = options.deps ?? {};

  if (chain === "base") return baseCheck(address, ensName, deps);

  const sepolia = await sepoliaCheck(address, ensName, deps);
  if (chain === "sepolia" || sepolia.json.verdict !== "unknown") return sepolia;

  // Not known on Sepolia: with the default `auto`, also try the Base scan.
  const lookup = deps.lookupBase ?? lookupBaseHook;
  return lookup(address) ? baseCheck(address, ensName, deps) : sepolia;
}

async function sepoliaCheck(
  address: Address,
  ensName: string,
  deps: CheckHookDeps,
): Promise<{ text: string; json: HookVerdict }> {
  let check: HookCheck;
  try {
    const read =
      deps.checkSepolia ??
      ((hook: Address) => checkHook(hook, { namespace: hooksNamespace() }));
    check = await withTimeout(`Reading Hook Radar record for ${address}`, read(address));
  } catch (error) {
    throw new Error(`Could not read the Hook Radar record for ${address}: ${firstLine(error)}`);
  }

  // Injected Sepolia fixtures are complete: only read ENS when there is no fixture,
  // or when the test supplies its own reputation reader.
  const readRep =
    deps.readReputation ?? (deps.checkSepolia ? null : readReputation);
  let reputation: HookReputation | null = null;
  if (readRep) {
    try {
      reputation = await withTimeout(`Reading ENS record for ${address}`, readRep(address));
    } catch (error) {
      console.warn(`[hookwatch-mcp] ENS record unreadable for ${address}: ${firstLine(error)}`);
    }
  }

  let latest: LatestProof | null = null;
  if (check.status === "flagged" && check.lastProof != null) {
    try {
      const proof = await withTimeout(
        `Reading proof #${check.lastProof}`,
        getProof(check.lastProof),
      );
      latest = toLatestProof(proof, await proofTxHash(proof.proofId, proof.blockNumber));
    } catch (error) {
      console.warn(`[hookwatch-mcp] proof ${check.lastProof} unreadable: ${firstLine(error)}`);
    }
  }

  const json: HookVerdict = {
    hook: address,
    ensName,
    chain: SEPOLIA_CHAIN_LABEL,
    verdict: check.status,
    meaning: MEANING[check.status],
    advice: ADVICE[check.status],
    chainId: SEPOLIA_CHAIN_ID,
    cleanTrades: check.cleanTrades,
    shortfalls: check.shortfalls,
    worstGapBps: check.worstGapBps,
    source: check.source,
    latestProof: latest,
    reputation,
    ...(check.status === "unknown" ? { canChangeSwapAmounts: canChangeSwapAmounts(address) } : {}),
    links: {
      ens: `https://sepolia.app.ens.domains/${ensName}`,
      hook: `${EXPLORER}/address/${address}`,
      router: `${EXPLORER}/address/${defaultHookWatch()}`,
    },
  };

  const heading = `${check.status.toUpperCase()}: ${short(address)} (${ensName})`;
  const colorLine = MEANING[check.status];
  const recordLine =
    `Record: ${check.cleanTrades} clean guarded trade(s), ${check.shortfalls} shortfall(s), ` +
    `worst gap ${(check.worstGapBps / 100).toFixed(2)}%.`;
  const proofLine = latest
    ? `Latest proof #${latest.id}: paid ${latest.paidPct}% of its own quote ` +
      `(${latest.gapPct}% short) in block ${latest.blockNumber}` +
      (latest.txUrl ? `, tx ${latest.txUrl}` : `, ${latest.blockUrl}`) +
      "."
    : check.status === "flagged"
      ? "A shortfall is on record, but its proof could not be read just now."
      : "No shortfall proof on record.";

  return {
    text: [
      heading,
      colorLine,
      proofLine,
      recordLine,
      ...(reputation ? [reputationSummary(reputation)] : []),
      ...(check.status === "unknown" ? [canChangeLine(address)] : []),
      `Advice: ${ADVICE[check.status]}`,
    ].join("\n"),
    json,
  };
}

const BASE_MEANING: Record<PoolStatus, string> = {
  clean:
    "At pool level, every replay of a real trade through this hook paid at least its " +
    "V4Quoter quote; nothing settled short in the scanned window.",
  shortfall:
    "At pool level, at least one replayed trade settled below its V4Quoter quote. That is " +
    "replay evidence, not an on-chain ShortfallProof.",
  unknown:
    "No replay in the scanned window produced a measurable pool-level answer for this hook, " +
    "so nothing is proven either way.",
};

const BASE_ADVICE: Record<PoolStatus, string> = {
  clean:
    "No pool-level shortfall on record in this window. Replay evidence only: it is not a " +
    "guarantee about future swaps.",
  shortfall: "Do not swap through this hook: a replay settled the pool below its quote.",
  unknown:
    "No evidence either way at pool level. Treat it as unverified, and prefer a hook with a " +
    "measured clean replay.",
};

function baseCheck(
  address: Address,
  ensName: string,
  deps: CheckHookDeps,
): { text: string; json: BaseHookVerdict } {
  const lookup = deps.lookupBase ?? lookupBaseHook;
  const entry = lookup(address);
  const poolStatus: PoolStatus = entry?.poolStatus ?? "unknown";
  const verdict = baseVerdict(poolStatus);

  let meta: ReturnType<typeof baseScanMeta>;
  try {
    meta = baseScanMeta();
  } catch {
    meta = {
      chain: "base",
      chainId: BASE_CHAIN_ID,
      label: "information, not proof",
      generatedAt: "unknown",
      headline: "Base scan data unavailable",
      blockRange: { from: 0, to: 0, blocks: 0 },
    };
  }

  const json: BaseHookVerdict = {
    hook: address,
    ensName,
    chain: BASE_CHAIN_LABEL,
    chainId: BASE_CHAIN_ID,
    verdict,
    poolStatus,
    userStatus: entry?.status ?? "unknown",
    meaning: BASE_MEANING[poolStatus],
    advice: BASE_ADVICE[poolStatus],
    swapsChecked: entry?.swapsChecked ?? 0,
    caveat: BASE_CAVEAT,
    ...(verdict === "unknown" ? { canChangeSwapAmounts: canChangeSwapAmounts(address) } : {}),
    scan: {
      blockRange: meta.blockRange,
      generatedAt: meta.generatedAt,
      headline: meta.headline,
    },
    links: { hook: `${BASE_EXPLORER}/address/${address}` },
  };

  // Base hooks have no Hook Radar ENS record (ENSv2 is Sepolia-only), so no name here.
  const heading = `${verdict.toUpperCase()} (${BASE_CHAIN_LABEL}): ${short(address)}`;
  const recordLine = entry
    ? `Pool-level record: ${poolStatus} over ${entry.swapsChecked} replayed swap(s) in blocks ` +
      `${meta.blockRange.from}..${meta.blockRange.to}; user level ${entry.status} (context only).`
    : `This hook is not in the Base scan (blocks ${meta.blockRange.from}..${meta.blockRange.to}), ` +
      `so there is no replay evidence for it.`;
  return {
    text: [
      heading,
      recordLine,
      ...(verdict === "unknown" ? [canChangeLine(address)] : []),
      `Caveat: ${BASE_CAVEAT}`,
      `Advice: ${BASE_ADVICE[poolStatus]}`,
    ].join("\n"),
    json,
  };
}

/** Tool 3: one proof by id. */
export async function getProofTool(id: number): Promise<{
  text: string;
  json: Record<string, unknown>;
}> {
  if (!Number.isInteger(id) || id < 0) {
    throw new UserInputError("Proof id must be a whole number, 0 or greater.");
  }
  let proof: ShortfallProof;
  try {
    proof = await withTimeout(`Reading proof #${id}`, getProof(id));
  } catch (error) {
    throw new Error(
      `Could not read proof #${id} on Sepolia: ${firstLine(error)}. ` +
        `If it is past the latest id, use recent_proofs to see the newest proofs.`,
    );
  }
  const txHash = await proofTxHash(proof.proofId, proof.blockNumber);
  const latest = toLatestProof(proof, txHash);
  const json = {
    ...latest,
    hook: proof.hook,
    poolId: proof.poolId,
    trader: proof.trader,
    zeroForOne: proof.zeroForOne,
    amountIn: proof.amountIn.toString(),
    chainId: SEPOLIA_CHAIN_ID,
    links: {
      hook: `${EXPLORER}/address/${proof.hook}`,
      trader: `${EXPLORER}/address/${proof.trader}`,
      router: `${EXPLORER}/address/${defaultHookWatch()}`,
    },
  };
  const text = [
    `ShortfallProof #${proof.proofId}: hook ${proof.hook} paid ${latest.paidPct}% of its own V4Quoter quote ` +
      `(${latest.gapPct}% short, ${proof.gapBps} bps).`,
    `Quoted ${latest.quoted}, settled ${latest.settled} (raw token units). Pool ${proof.poolId}, ` +
      `trader ${proof.trader}, block ${proof.blockNumber}.`,
    latest.txUrl ? `Transaction: ${latest.txUrl}` : `Block: ${latest.blockUrl}`,
  ].join("\n");
  return { text, json };
}

/** Tool 4: latest proofs, newest first. */
export async function recentProofsTool(limit: number): Promise<{
  text: string;
  json: Record<string, unknown>;
}> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw new UserInputError("limit must be a whole number from 1 to 20.");
  }
  let proofs: ShortfallProof[];
  try {
    proofs = await withTimeout("Listing proofs", listProofs());
  } catch (error) {
    throw new Error(`Could not read Hook Radar proofs from Sepolia: ${firstLine(error)}`);
  }
  const newest = [...proofs].reverse().slice(0, limit);
  const items = newest.map((proof) => ({
    id: proof.proofId,
    hook: proof.hook,
    gapBps: proof.gapBps,
    gapPct: (proof.gapBps / 100).toFixed(2),
    paidPct: pct(proof.settled, proof.quoted),
    blockNumber: proof.blockNumber,
    blockUrl: `${EXPLORER}/block/${proof.blockNumber}`,
    links: { hook: `${EXPLORER}/address/${proof.hook}` },
  }));
  const json = {
    chainId: SEPOLIA_CHAIN_ID,
    totalProofs: proofs.length,
    returned: items.length,
    proofs: items,
  };
  const text =
    items.length === 0
      ? "Hook Radar has no shortfall proofs yet."
      : [
          `${proofs.length} proof(s) on Sepolia, newest ${items.length}:`,
          ...items.map(
            (p) =>
              `#${p.id} ${short(p.hook)} — ${p.gapPct}% short (paid ${p.paidPct}% of quote), block ${p.blockNumber}`,
          ),
        ].join("\n");
  return { text, json };
}

export type SafeQuoteInput = {
  /** 0x address, or hwETH / hwUSD (case-insensitive) on Sepolia. */
  tokenIn: string;
  /** 0x address, or hwETH / hwUSD (case-insensitive) on Sepolia. */
  tokenOut: string;
  /** Exact-input amount in raw token units (decimal string or whole number). */
  amount: string | number;
  /** 11155111 (Sepolia, default) or 8453 (Base). */
  chainId?: number;
  swapper?: string;
};

export type SafeQuoteDeps = {
  /** Tests only; the server always reads `UNISWAP_API_KEY` from the environment. */
  apiKey?: string;
  fetchImpl?: typeof fetch;
  endpoint?: string;
  /** Tests only; replaces the per-hook verdict lookup. */
  verdictFor?: (hook: Address) => Promise<RouteHookVerdict>;
  /** Tests only; replaces the live check (one call per route split). */
  probe?: (chainId: number, legs: V4Leg[], amountIn: bigint) => Promise<Map<string, LiveProbe>>;
};

export type RouteHookReport = {
  hook: Address;
  verdict: RouteVerdict;
  source: "sepolia-onchain" | "base-replay" | "uncovered" | "custom" | "no-hook";
  cleanTrades?: number;
  shortfalls?: number;
  worstGapBps?: number;
  poolStatus?: PoolStatus;
  swapsChecked?: number;
  /** Live check run just now: the hook's quote vs an ordinary swap, same block. */
  live?: LiveProbe;
};

/**
 * A hook report verdict. `live-clean` is a hook with no Hook Radar record that only
 * passed the live check just now: promising, never to be reported as `clean`.
 */
export type RouteVerdict = RouteHookVerdict | "live-clean";

/** Record verdict and live verdict combined: any flag wins, then a record, then live. */
function combineVerdicts(recorded: RouteVerdict, live?: RouteHookVerdict): RouteVerdict {
  if (recorded === "flagged" || live === "flagged") return "flagged";
  if (recorded === "clean" || recorded === "live-clean") return recorded;
  if (live === "clean") return "live-clean";
  return "unknown";
}

const LIVE_BUDGET_MS = Number(process.env.MCP_LIVE_CHECK_MS ?? 15_000);

async function liveChecks(
  chainId: number,
  splits: V4Leg[][],
  amountIn: bigint,
  probe: NonNullable<SafeQuoteDeps["probe"]>,
): Promise<Map<string, LiveProbe>> {
  const merged = new Map<string, LiveProbe>();
  const run = async () => {
    for (const legs of splits) {
      const found = await probe(chainId, legs, legs[0]?.amountIn ?? amountIn);
      for (const [hook, result] of found) {
        const prior = merged.get(hook);
        // Keep the worst result when a hook appears in more than one split.
        if (!prior || result.verdict === "flagged" || (prior.verdict === "unknown" && result.verdict === "clean")) {
          merged.set(hook, result);
        }
      }
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      run(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("live check timed out")), LIVE_BUDGET_MS);
      }),
    ]);
  } catch {
    // A slow or failed live check leaves the hook at its recorded verdict.
  } finally {
    if (timer) clearTimeout(timer);
  }
  return merged;
}

export function parseAddress(value: string, field: string): Address {
  const raw = String(value ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    throw new UserInputError(`${field} must be a 0x-prefixed 20-byte address.`);
  }
  return getAddress(raw.toLowerCase());
}

export function parseAmount(value: string | number): bigint {
  const raw = typeof value === "number" ? String(value) : String(value ?? "").trim();
  if (!/^\d+$/.test(raw)) {
    throw new UserInputError(
      "amount must be a whole number of raw token units (no decimals, no scientific notation).",
    );
  }
  const amount = BigInt(raw);
  if (amount <= 0n) throw new UserInputError("amount must be greater than 0.");
  return amount;
}

function routeAdvice(overall: string, hooks: RouteHookReport[]): string {
  if (overall === "flagged") {
    const flagged = hooks.filter((h) => h.verdict === "flagged").map((h) => short(h.hook));
    const isOne = flagged.length === 1;
    return `Do not take this route: ${isOne ? "hook" : "hooks"} ${flagged.join(", ")} ${
      isOne ? "is" : "are"
    } flagged.`;
  }
  if (overall === "clean") {
    const hooked = hooks.filter((h) => h.source !== "no-hook");
    const liveChecked = hooked.length > 0 && hooked.every((h) => h.live?.verdict === "clean");
    return liveChecked
      ? "No hook on this route has a shortfall on record, and every hook paid an ordinary swap what it quoted in the live check just now."
      : "No hook in this route has a shortfall on record.";
  }
  const liveOnly = hooks.filter((h) => h.verdict === "live-clean").map((h) => short(h.hook));
  const unknownHooks = hooks.filter((h) => h.verdict === "unknown");
  const unknown = unknownHooks.map((h) => short(h.hook));
  const liveReason = unknownHooks.find((h) => h.live)?.live?.reason;
  const reason =
    liveOnly.length > 0
      ? `hook ${liveOnly.join(", ")}: no Hook Radar record yet; passed one live check only`
      : hooks.length === 0
        ? "the quote had no v4 hook legs Hook Radar could read"
        : unknown.length > 0
          ? `hook ${unknown.join(", ")} has no record and the live check could not run${liveReason ? ` (${liveReason})` : ""}`
          : "the route could not be verified";
  return `Route not verified: ${reason}. Treat it as unverified and prefer a route whose hooks are clean.`;
}

/**
 * Tool 2: ask Uniswap's Trading API for its best route, then check every v4 hook on it.
 *
 * The API key comes only from `UNISWAP_API_KEY` on the server. Without it the tool is
 * disabled with a clear message and the server still starts. The key is never logged
 * or echoed in any output.
 */
export async function safeQuoteTool(
  input: SafeQuoteInput,
  deps: SafeQuoteDeps = {},
): Promise<{ text: string; json: Record<string, unknown> }> {
  const apiKey = (deps.apiKey ?? process.env.UNISWAP_API_KEY ?? "").trim();
  if (!apiKey) {
    return {
      text:
        "safe_quote is disabled on this server (no Uniswap API key). Set UNISWAP_API_KEY on the " +
        "server to enable it; check_hook still works without a key.",
      json: { enabled: false, tool: "safe_quote", reason: "no Uniswap API key" },
    };
  }

  const chainId = input.chainId ?? SEPOLIA_CHAIN_ID;
  if (!Number.isInteger(chainId) || chainId <= 0) {
    throw new UserInputError("chainId must be a positive whole number (11155111 Sepolia, 8453 Base).");
  }
  // The two demo tokens live on Sepolia, so only that chain accepts their symbols.
  const allowSymbols = chainId === SEPOLIA_CHAIN_ID;
  const tokenIn = resolveToken(input.tokenIn, "tokenIn", allowSymbols).address;
  const tokenOut = resolveToken(input.tokenOut, "tokenOut", allowSymbols).address;
  if (tokenIn.toLowerCase() === tokenOut.toLowerCase()) {
    throw new UserInputError("tokenIn and tokenOut must be different tokens.");
  }
  const amountIn = parseAmount(input.amount);
  const swapper = input.swapper?.trim()
    ? parseAddress(input.swapper, "swapper")
    : ZERO_ADDRESS;
  const endpoint =
    deps.endpoint ?? process.env.UNISWAP_TRADING_API ?? DEFAULT_TRADING_API;

  const reports = new Map<string, RouteHookReport>();
  const verdictFor = async (hook: Address): Promise<RouteHookVerdict> => {
    if (deps.verdictFor) {
      const verdict = await deps.verdictFor(hook);
      reports.set(hook.toLowerCase(), { hook, verdict, source: "custom" });
      return verdict;
    }
    if (chainId === SEPOLIA_CHAIN_ID) {
      try {
        const check = await withTimeout(
          `Reading Hook Radar record for ${hook}`,
          checkHook(hook, { namespace: hooksNamespace() }),
        );
        reports.set(hook.toLowerCase(), {
          hook,
          verdict: check.status,
          source: "sepolia-onchain",
          cleanTrades: check.cleanTrades,
          shortfalls: check.shortfalls,
          worstGapBps: check.worstGapBps,
        });
        return check.status;
      } catch (error) {
        throw new Error(`Could not read the Hook Radar record for ${hook}: ${firstLine(error)}`);
      }
    }
    if (chainId === BASE_CHAIN_ID) {
      const entry = lookupBaseHook(hook);
      const verdict = entry ? baseVerdict(entry.poolStatus) : "unknown";
      reports.set(hook.toLowerCase(), {
        hook,
        verdict,
        source: "base-replay",
        poolStatus: entry?.poolStatus,
        swapsChecked: entry?.swapsChecked,
      });
      return verdict;
    }
    reports.set(hook.toLowerCase(), { hook, verdict: "unknown", source: "uncovered" });
    return "unknown";
  };

  let check: Awaited<ReturnType<typeof checkUniswapRoute>>;
  try {
    check = await checkUniswapRoute({
      endpoint,
      apiKey,
      chainId,
      tokenIn,
      tokenOut,
      amountIn,
      swapper,
      fetchImpl: deps.fetchImpl,
      verdictFor,
    });
  } catch (error) {
    throw new Error(`Could not get a Uniswap quote or check its route: ${firstLine(error)}`);
  }

  const splits = check.route.splits ?? [];
  const live =
    splits.length > 0
      ? await liveChecks(chainId, splits, amountIn, deps.probe ?? ((c, legs, a) => probeRoute(c, legs, a)))
      : new Map<string, LiveProbe>();

  const hooks: RouteHookReport[] = check.verdicts.map((entry) => {
    if (/^0x0{40}$/i.test(entry.hook)) {
      return { hook: entry.hook, verdict: "clean", source: "no-hook" };
    }
    const report: RouteHookReport = reports.get(entry.hook.toLowerCase()) ?? {
      hook: entry.hook,
      verdict: entry.verdict,
      source: "uncovered",
    };
    const result = live.get(entry.hook.toLowerCase());
    if (!result) return report;
    return { ...report, verdict: combineVerdicts(report.verdict, result.verdict), live: result };
  });
  const overall: "flagged" | "unverified" | "clean" = hooks.some((h) => h.verdict === "flagged")
    ? "flagged"
    : hooks.length === 0 || hooks.some((h) => h.verdict !== "clean")
      ? "unverified"
      : "clean";
  const advice = routeAdvice(overall, hooks);
  const usesBaseReplay = hooks.some((h) => h.source === "base-replay");

  const json = {
    enabled: true,
    tool: "safe_quote",
    chainId,
    tokenIn,
    tokenOut,
    swapper,
    amountIn: amountIn.toString(),
    amountOut: check.route.amountOut.toString(),
    route: check.route.routeString ?? null,
    hooks,
    overall,
    advice,
    ...(live.size > 0 ? { liveCaveat: LIVE_CAVEAT } : {}),
    ...(usesBaseReplay ? { caveat: BASE_CAVEAT } : {}),
  };

  const routeText = check.route.routeString ? `Route: ${check.route.routeString}` : "Route: (no route string)";
  const hookText =
    hooks.length === 0
      ? "Hooks: none parsed from the quote."
      : `Hooks: ${hooks
          .map((h) =>
            h.source === "no-hook"
              ? "no-hook pool"
              : `${short(h.hook)} (${
                  h.verdict === "live-clean" ? "live-clean, no record" : h.verdict
                }${h.live ? `; live check: ${h.live.reason}` : ""})`,
          )
          .join(", ")}.`;
  const text = [
    `Safe quote on chain ${chainId}: ${amountIn.toString()} in → ${check.route.amountOut.toString()} out (raw units).`,
    routeText,
    hookText,
    ...(usesBaseReplay ? [`Caveat: ${BASE_CAVEAT}`] : []),
    ...(live.size > 0 ? [`Live check: ${LIVE_CAVEAT}`] : []),
    `Advice: ${advice}`,
  ].join("\n");

  return { text, json };
}

/** Tool 6: what this server is, how the verdict works, and its limits. */
export function aboutTool(): { text: string; json: Record<string, unknown> } {
  const json = {
    name: "Hook Radar",
    chain: "Ethereum Sepolia (11155111)",
    chains: [
      "Ethereum Sepolia (11155111): on-chain ShortfallProof verdicts",
      BASE_CHAIN_LABEL + " (8453): pool-level replay scan, information not proof",
    ],
    router: defaultHookWatch(),
    ensNamespace: hooksNamespace(),
    verdicts: ["flagged", "clean", "unknown"],
    how: "Hook Radar quotes a swap through the hook with Uniswap v4's V4Quoter, executes it through the hook at the same state, and compares settled output to the quote in the same transaction. A shortfall becomes a ShortfallProof. flagged = at least one recorded shortfall; clean = guarded trades observed and none short; unknown = no record.",
    baseCoverage:
      "Check a Sepolia-unknown hook against the committed Base scan (blocks 66,330,001..66,405,000): " +
      "pool-level replay verdicts only. " +
      BASE_CAVEAT,
    safeQuote: {
      tool: "safe_quote",
      enabledBy: "UNISWAP_API_KEY on the server",
      disabled: "Returns a clear disabled message and the server still starts; the key is never logged.",
      does: "Asks the Uniswap Trading API for its best route, then runs check_hook's verdict on every v4 hook on that route.",
      liveCheck:
        "For each hooked step it also asks Uniswap's V4Quoter for a quote and simulates the same swap as an ordinary caller at one pinned block, then compares. Paid less than the quote by more than 0.1 bps is flagged; equal is clean; could not run is unknown with the reason. A hook with no record is reported as live-clean (it passed one live check, still unverified), never as clean. It is a simulation, not the on-chain ShortfallProof.",
    },
    findRoute: {
      tool: "find_route",
      does: "Use this when the user wants to swap but has not named a hook or pool: Hook Radar lists the known pools for the token pair, checks each pool's hook against its ENS reputation, and simulates an ordinary swap in every pool at one pinned block. Flagged pools are always dropped. The rest are ranked in safety tiers: pools with no hook, or with a clean recorded history (cleanTrades > 0, no shortfalls) that also pass the live check, come first; pools whose hook has no record and only passed the live check come second and are reported as live-clean, never clean. Within the highest non-empty tier, the best simulated output wins.",
      poolList: "Sepolia candidates are the union of the hookwatch.pools text record on hookwatch.eth, every poolsOf(hook) in the HookRegistry, and a bundled Sepolia copy when the record is unreadable, deduped by pool key. poolsSource lists which sources answered. Base asks the Uniswap Trading API for a route instead, so it needs UNISWAP_API_KEY.",
      noKey: "find_route on Sepolia needs no API key; Base routing does.",
      liveCheck: "The same simulation as safe_quote: a simulation, not the on-chain ShortfallProof.",
    },
    listHooks: {
      tool: "list_hooks",
      does: "The hook directory for agents: Sepolia rows come from the HookRegistry (name, description, registrant, ENS name, pool count) with reputation from the five hookwatch.* ENS records; Base rows come from the committed replay scan sorted by swaps checked. Registry names and descriptions are registrant-supplied text, quoted and marked as such. Every row decodes the hook's 14 v4 permission bits into flag names and plain-words capabilities (e.g. can change the fee or price). Filter with query on name, address or ENS name.",
      chains: "chain=all (default) lists both, up to limit rows per chain (default 20).",
      noRegistry: "The HookRegistry has a default live Sepolia address; set HOOK_REGISTRY_ADDRESS to the zero address to treat it as not deployed. list_hooks then still returns Base rows and says the Sepolia registry is empty.",
    },
    limits: [
      "Sepolia verdicts are on-chain proofs; Base coverage is replay evidence, not an on-chain ShortfallProof.",
      "A clean verdict means the trades Hook Radar observed were clean. It is not a guarantee about future swaps or unseen code paths.",
      "unknown is not a clean bill of health.",
      "check_pool(poolId) is not supported: Hook Radar has no on-chain poolId→hook registry. Pass the hook address.",
      "Read-only: no chain writes, public Sepolia RPCs.",
      "safe_quote is disabled unless the server has UNISWAP_API_KEY; without it use check_hook.",
    ],
    demoTokens: DEMO_TOKEN_LIST.map((token) => ({
      symbol: token.symbol,
      address: token.address,
      decimals: token.decimals,
      link: `${EXPLORER}/address/${token.address}`,
    })),
    governedStatus: {
      tool: "governed_status",
      does: "Reads the live Bloxchain governed demo account on Sepolia: the routine cap, the owner, agent and broadcaster, the hwETH and hwUSD balances, pending time-locked requests with release times, and the last allowed, held and rejected demo transactions with Etherscan links. Read-only, no arguments.",
    },
    tools: [
      "check_hook",
      "safe_quote",
      "find_route",
      "prepare_swap",
      "list_hooks",
      "governed_status",
      "get_proof",
      "recent_proofs",
      "about",
    ],
    prompts: ["before_swap"],
    links: {
      router: `${EXPLORER}/address/${defaultHookWatch()}`,
      ens: "https://sepolia.app.ens.domains/hookwatch.eth",
    },
  };
  const text = [
    "Hook Radar checks whether a Uniswap v4 hook pays out what it quotes. It quotes through the hook with V4Quoter, runs the swap at the same state, and compares settled output to the quote in one transaction; a gap is recorded as an on-chain shortfall proof.",
    "Verdicts: flagged = at least one proven shortfall (do not swap through it); clean = guarded trades were clean (history, not a guarantee); unknown = no evidence either way.",
    "Chains: Ethereum Sepolia gives on-chain proof verdicts. Base (8453) coverage is a committed pool-level replay scan: information, not proof. check_hook defaults to chain=auto, which falls back to the Base scan when a hook is unknown on Sepolia.",
    "safe_quote asks the Uniswap Trading API for its best route and checks every hook on it. It is enabled only when the server has UNISWAP_API_KEY; otherwise it says so and the rest of the server keeps working.",
    "safe_quote also checks each hooked step live: it quotes with V4Quoter and simulates the same swap as an ordinary caller at one pinned block, then compares. A hook with no record is reported as live-clean (passed one live check, still unverified), never clean. It is a simulation, not the on-chain ShortfallProof.",
    "find_route is for when the user wants to swap but has not named a hook or pool: it finds the safest pool for the token pair. On Sepolia its candidate pools are the hookwatch.pools record on hookwatch.eth, every pool the HookRegistry reports for a registered hook, and a bundled copy when the record is unreadable, deduped by pool key. It checks each pool's ENS reputation, simulates an ordinary swap in every pool at one pinned block, always drops flagged pools, then ranks what is left in safety tiers: no-hook pools and hooks with a clean recorded history plus a clean live check come first, and hooks with no record that passed only the live check come second and are reported as live-clean, never clean. Within the top non-empty tier the best payout wins; if the pick has no record, the answer says \"no Hook Radar record yet; passed one live check only\". On Base it asks the Uniswap Trading API for a route and checks its hooks, so it needs UNISWAP_API_KEY; Sepolia find_route needs no key.",
    "list_hooks is the hook directory for agents: it lists Sepolia HookRegistry entries (name, description, registrant, ENS name, pool count, ENS reputation) and Base scan hooks sorted by real swaps checked, and decodes each hook's 14 v4 permission bits into names and plain-words capabilities such as can change the fee or price. Registry names and descriptions are registrant-supplied text: they are quoted and marked as such. Filter with query on name, address or ENS name.",
    `Sepolia demo tokens (18 decimals): ${DEMO_TOKEN_LIST.map((token) => `${token.symbol} ${token.address}`).join(", ")}. find_route, prepare_swap and safe_quote accept these symbols (case-insensitive) in place of addresses; for find_route, a symbol with a small amount like 1 or 0.5 is read as whole tokens (×1e18), while a large integer stays raw units.`,
    "governed_status reads the live Bloxchain governed demo account on Sepolia: its plain-words rules, owner, agent and broadcaster, hwETH and hwUSD balances, pending time-locked requests with release times, and the last allowed, held and rejected demo transactions with Etherscan links. Read-only, no arguments.",
    "Limits: read-only, no chain writes. Pool ids cannot be resolved to hooks here, so pass the hook address.",
    `Router ${defaultHookWatch()}, ENS namespace ${hooksNamespace()}.`,
  ].join("\n");
  return { text, json };
}

export function short(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

export function firstLine(error: unknown): string {
  const message = (error as Error)?.message ?? String(error);
  return message.split("\n")[0] ?? message;
}
