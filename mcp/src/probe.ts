import {
  createPublicClient,
  decodeErrorResult,
  encodeFunctionData,
  getAddress,
  http,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { randomBytes } from "node:crypto";
import { HOOK_PROBE_RUNTIME } from "./probe-bytecode.js";

export {
  HOOK_FLAGS,
  HOOK_FLAGS_ALL,
  canChangeSwapAmounts,
  decodeHookFlags,
  hookCapabilities,
  hookFlagBits,
  hookPermissionFlags,
} from "./flags.js";

/**
 * Live hook check, run on demand when a route goes through a hook.
 *
 * For each hooked v4 step of a route, at one pinned block:
 *  1. ask Uniswap's V4Quoter what the step pays (the quote), and
 *  2. swap the same amount through the same pool as an ordinary caller, using a probe
 *     contract placed at a throwaway address by an eth_call state override. The swap
 *     reverts with its result, so nothing settles and no funds or keys are needed.
 * If the ordinary caller is paid less than the quote, the hook treats quotes and real
 * swaps differently: that is the shortfall Hook Radar exists to catch.
 *
 * This is a simulation, not the on-chain ShortfallProof. A hook that detects simulation
 * itself (gas, coinbase, etc.) can still pass it; only the on-chain router rules that out.
 */

export type LiveVerdict = "clean" | "flagged" | "unknown";

export type V4Leg = {
  tokenIn: Address;
  tokenOut: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
  /** Present on the first step of a route (Uniswap sends it there). */
  amountIn?: bigint;
};

export type LiveProbe = {
  hook: Address;
  verdict: LiveVerdict;
  block: string;
  amountIn: string;
  quoted?: string;
  simulated?: string;
  gapBps?: number;
  reason: string;
};

type ChainLive = { poolManager: Address; v4Quoter: Address; rpcUrl: string };

/** Uniswap v4 deployments (developers.uniswap.org, checked 5 Dec 2026). */
export const LIVE_CHAINS: Record<number, ChainLive> = {
  8453: {
    poolManager: "0x498581fF718922c3f8e6A244956aF099B2652b2b",
    v4Quoter: "0xE1A6C5803e3c44368b171BD680c7D32dfc92CA47",
    rpcUrl: process.env.BASE_RPC_URL ?? "https://base-rpc.publicnode.com",
  },
  11155111: {
    poolManager: "0xE03A1074c86CFeDd5C142C4F04F1a1536e203543",
    v4Quoter: "0x68aFa8b853cAa7a2D40B0F6AEE5C4DbC147C8244",
    rpcUrl: process.env.SEPOLIA_RPC_URL ?? process.env.RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com",
  },
};

/** Same tolerance as the Base scan: 0.1 basis points. */
export const LIVE_TOLERANCE_BPS = 0.1;
const ZERO: Address = "0x0000000000000000000000000000000000000000";

/**
 * A fresh random address. The probe contract and the simulated caller must not be
 * fixed, published addresses: a hook could pay fairly only when it sees them (just
 * as it might for the V4Quoter) and pass the check while shorting real swaps.
 */
export function randomAddress(): Address {
  for (;;) {
    const candidate = getAddress(`0x${randomBytes(20).toString("hex")}`);
    if (candidate.toLowerCase() !== ZERO) return candidate;
  }
}

/** A fresh probe address and a distinct caller address for one check. */
export function randomProbeAddresses(): { probe: Address; caller: Address } {
  const caller = randomAddress();
  let probe = randomAddress();
  while (probe.toLowerCase() === caller.toLowerCase()) probe = randomAddress();
  return { probe, caller };
}

const poolKeyComponents = [
  { name: "currency0", type: "address" },
  { name: "currency1", type: "address" },
  { name: "fee", type: "uint24" },
  { name: "tickSpacing", type: "int24" },
  { name: "hooks", type: "address" },
] as const;

const quoterAbi = [
  {
    type: "function",
    name: "quoteExactInputSingle",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "poolKey", type: "tuple", components: poolKeyComponents },
          { name: "zeroForOne", type: "bool" },
          { name: "exactAmount", type: "uint128" },
          { name: "hookData", type: "bytes" },
        ],
      },
    ],
    outputs: [
      { name: "amountOut", type: "uint256" },
      { name: "gasEstimate", type: "uint256" },
    ],
  },
] as const;

const probeAbi = [
  {
    type: "function",
    name: "probe",
    stateMutability: "nonpayable",
    inputs: [
      { name: "manager", type: "address" },
      { name: "key", type: "tuple", components: poolKeyComponents },
      { name: "zeroForOne", type: "bool" },
      { name: "amountIn", type: "uint256" },
      { name: "hookData", type: "bytes" },
    ],
    outputs: [],
  },
  {
    type: "error",
    name: "ProbeResult",
    inputs: [
      { name: "amount0", type: "int128" },
      { name: "amount1", type: "int128" },
    ],
  },
] as const;

export function sortKey(leg: V4Leg) {
  const a = getAddress(leg.tokenIn);
  const b = getAddress(leg.tokenOut);
  const zeroForOne = BigInt(a) < BigInt(b);
  return {
    key: {
      currency0: zeroForOne ? a : b,
      currency1: zeroForOne ? b : a,
      fee: leg.fee,
      tickSpacing: leg.tickSpacing,
      hooks: getAddress(leg.hooks),
    },
    zeroForOne,
  };
}

/** Basis points the simulated payout is below the quote (positive = paid less). */
export function gapBps(quoted: bigint, simulated: bigint): number {
  if (quoted === 0n) return 0;
  return Number(((quoted - simulated) * 1_000_000n) / quoted) / 100;
}

export function classify(quoted: bigint, simulated: bigint): LiveVerdict {
  return gapBps(quoted, simulated) > LIVE_TOLERANCE_BPS ? "flagged" : "clean";
}

function revertData(error: unknown): Hex | undefined {
  let e: any = error;
  for (let i = 0; e && i < 8; i++) {
    const data = e.data ?? e.raw;
    if (typeof data === "string" && data.startsWith("0x")) return data as Hex;
    if (data && typeof data.data === "string") return data.data as Hex;
    e = e.cause;
  }
  return undefined;
}

function short(text: unknown): string {
  const s = text instanceof Error ? (text as any).shortMessage ?? text.message : String(text);
  return s.split("\n")[0].slice(0, 160);
}

/** Output paid to the caller for one exact-input step, from the probe's revert. */
async function simulateStep(
  client: PublicClient,
  chain: ChainLive,
  block: bigint,
  key: ReturnType<typeof sortKey>["key"],
  zeroForOne: boolean,
  amountIn: bigint,
  addresses: { probe: Address; caller: Address },
): Promise<bigint> {
  const data = encodeFunctionData({
    abi: probeAbi,
    functionName: "probe",
    args: [chain.poolManager, key, zeroForOne, amountIn, "0x"],
  });
  let raw: Hex | undefined;
  try {
    await client.call({
      account: addresses.caller,
      to: addresses.probe,
      data,
      blockNumber: block,
      stateOverride: [{ address: addresses.probe, code: HOOK_PROBE_RUNTIME }],
    });
  } catch (error) {
    raw = revertData(error);
    if (!raw) throw new Error(`simulated swap failed: ${short(error)}`);
  }
  if (!raw) throw new Error("simulated swap returned without a result");
  let decoded;
  try {
    decoded = decodeErrorResult({ abi: probeAbi, data: raw });
  } catch {
    throw new Error(`simulated swap reverted inside the pool or hook (${raw.slice(0, 10)})`);
  }
  const [amount0, amount1] = decoded.args as readonly [bigint, bigint];
  const out = zeroForOne ? amount1 : amount0;
  if (out < 0n) throw new Error("simulated swap paid nothing out");
  return out;
}

async function quoteStep(
  client: PublicClient,
  chain: ChainLive,
  block: bigint,
  key: ReturnType<typeof sortKey>["key"],
  zeroForOne: boolean,
  amountIn: bigint,
  caller: Address,
): Promise<bigint> {
  const { result } = await client.simulateContract({
    address: chain.v4Quoter,
    abi: quoterAbi,
    functionName: "quoteExactInputSingle",
    args: [{ poolKey: key, zeroForOne, exactAmount: amountIn, hookData: "0x" }],
    blockNumber: block,
    account: caller,
  });
  return result[0];
}

export type ProbeDeps = { client?: PublicClient; timeoutMs?: number; block?: bigint };

/** One pool measured at one pinned block: its quote (when hooked) and ordinary-swap output. */
export type ProbeStepResult = {
  block: string;
  amountIn: string;
  quoted?: string;
  simulated?: string;
  gapBps?: number;
  verdict: LiveVerdict;
  reason: string;
};

/**
 * Quote and simulate one pool at one pinned block, hooked or not.
 *
 * `probeRoute` only reports hooked steps; `find_route` needs the expected output of
 * every candidate pool, including a pool with no hook. A no-hook step is simulated
 * (nothing to compare, so it is clean); a hooked step is also quoted and classified
 * exactly like `probeRoute`.
 */
export async function probeStep(
  chainId: number,
  leg: V4Leg,
  amountIn: bigint,
  deps: ProbeDeps = {},
): Promise<ProbeStepResult> {
  const chain = LIVE_CHAINS[chainId];
  if (!chain) throw new Error(`no live check on chain ${chainId}`);
  const client =
    deps.client ??
    (createPublicClient({ transport: http(chain.rpcUrl, { timeout: deps.timeoutMs ?? 12_000 }) }) as PublicClient);
  const block = deps.block ?? (await client.getBlockNumber());
  const { key, zeroForOne } = sortKey(leg);
  const addresses = randomProbeAddresses();
  const simulated = await simulateStep(client, chain, block, key, zeroForOne, amountIn, addresses);
  const base = {
    block: block.toString(),
    amountIn: amountIn.toString(),
    simulated: simulated.toString(),
  };
  if (leg.hooks.toLowerCase() === ZERO) {
    return { ...base, verdict: "clean", reason: "no hook: the ordinary swap output is the expected output" };
  }
  let quoted: bigint;
  try {
    quoted = await quoteStep(client, chain, block, key, zeroForOne, amountIn, addresses.caller);
  } catch (error) {
    return { ...base, verdict: "unknown", reason: `the quoter could not price this step: ${short(error)}` };
  }
  const verdict = classify(quoted, simulated);
  const gap = gapBps(quoted, simulated);
  return {
    ...base,
    quoted: quoted.toString(),
    gapBps: gap,
    verdict,
    reason:
      verdict === "flagged"
        ? `a normal swap was paid ${gap} bps less than the quote`
        : "a normal swap was paid what the quote promised",
  };
}

/**
 * Walk the route step by step at one pinned block. Each hooked step is quoted and
 * simulated; the simulated output feeds the next step. Returns one result per hook.
 */
export async function probeRoute(
  chainId: number,
  legs: V4Leg[],
  amountIn: bigint,
  deps: ProbeDeps = {},
): Promise<Map<string, LiveProbe>> {
  const results = new Map<string, LiveProbe>();
  const chain = LIVE_CHAINS[chainId];
  const hooked = legs.filter((l) => l.hooks.toLowerCase() !== ZERO);
  if (hooked.length === 0) return results;
  const fail = (from: V4Leg[], block: string, amount: bigint, reason: string) => {
    for (const leg of from) {
      if (leg.hooks.toLowerCase() === ZERO || results.has(leg.hooks.toLowerCase())) continue;
      results.set(leg.hooks.toLowerCase(), {
        hook: getAddress(leg.hooks),
        verdict: "unknown",
        block,
        amountIn: amount.toString(),
        reason,
      });
    }
  };
  if (!chain) {
    fail(legs, "-", amountIn, `no live check on chain ${chainId}`);
    return results;
  }
  const client =
    deps.client ?? (createPublicClient({ transport: http(chain.rpcUrl, { timeout: deps.timeoutMs ?? 12_000 }) }) as PublicClient);
  let block: bigint;
  try {
    block = await client.getBlockNumber();
  } catch (error) {
    fail(legs, "-", amountIn, `could not reach the chain: ${short(error)}`);
    return results;
  }
  let amount = legs[0]?.amountIn ?? amountIn;
  const addresses = randomProbeAddresses();
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    const { key, zeroForOne } = sortKey(leg);
    const isHooked = leg.hooks.toLowerCase() !== ZERO;
    let simulated: bigint;
    try {
      simulated = await simulateStep(client, chain, block, key, zeroForOne, amount, addresses);
    } catch (error) {
      fail(legs.slice(i), block.toString(), amount, short(error));
      return results;
    }
    if (isHooked && !results.has(leg.hooks.toLowerCase())) {
      let quoted: bigint | undefined;
      let reason: string;
      let verdict: LiveVerdict;
      try {
        quoted = await quoteStep(client, chain, block, key, zeroForOne, amount, addresses.caller);
        verdict = classify(quoted, simulated);
        const gap = gapBps(quoted, simulated);
        reason =
          verdict === "flagged"
            ? `a normal swap was paid ${gap} bps less than the quote`
            : "a normal swap was paid what the quote promised";
      } catch (error) {
        verdict = "unknown";
        reason = `the quoter could not price this step: ${short(error)}`;
      }
      results.set(leg.hooks.toLowerCase(), {
        hook: getAddress(leg.hooks),
        verdict,
        block: block.toString(),
        amountIn: amount.toString(),
        ...(quoted !== undefined
          ? { quoted: quoted.toString(), simulated: simulated.toString(), gapBps: gapBps(quoted, simulated) }
          : { simulated: simulated.toString() }),
        reason,
      });
    }
    amount = simulated;
  }
  return results;
}
