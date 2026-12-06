import { describe, expect, test } from "bun:test";
import type { Address } from "viem";
import { canChangeSwapAmounts, classify, gapBps, sortKey, type LiveProbe, type V4Leg } from "../src/probe.js";
import { safeQuoteTool } from "../src/tools.js";
import { tradingApiQuote } from "../src/uniswap.js";

// No network: the live check is injected through `deps.probe`.
const KEY = "test-uniswap-key-not-real";
const WETH = "0x4200000000000000000000000000000000000006";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ETH = "0x0000000000000000000000000000000000000000";
const UNKNOWN_HOOK = "0xb08211d57032dd10b1974d4b876851a7f7596888";
// A hook with a pool-level `clean` replay in mcp/data/base-scan.json.
const BASE_CLEAN = "0x1270d979f91947a8ec8ab58094f1e3270ff300cc";

function routeBody(hook: string) {
  return {
    quote: {
      output: { amount: "1387137" },
      routeString: `[v4] 100.00% = [0%] [1] [${hook}] -> [0.05%] [10] [${ETH}]`,
      route: [
        [
          {
            type: "v4-pool",
            tokenIn: { address: WETH },
            tokenOut: { address: ETH },
            fee: "0",
            tickSpacing: "1",
            hooks: hook,
            amountIn: "1000000000000000",
          },
          {
            type: "v4-pool",
            tokenIn: { address: ETH },
            tokenOut: { address: USDC },
            fee: "500",
            tickSpacing: "10",
            hooks: ETH,
            amountOut: "1387137",
          },
        ],
      ],
    },
  };
}

const fetchFor = (hook: string) =>
  (async () =>
    new Response(JSON.stringify(routeBody(hook)), {
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;

function probeReturning(verdict: LiveProbe["verdict"], reason = "test") {
  const calls: V4Leg[][] = [];
  const probe = async (_chainId: number, legs: V4Leg[]) => {
    calls.push(legs);
    const out = new Map<string, LiveProbe>();
    for (const leg of legs) {
      if (/^0x0{40}$/i.test(leg.hooks)) continue;
      out.set(leg.hooks.toLowerCase(), {
        hook: leg.hooks as Address,
        verdict,
        block: "1",
        amountIn: String(leg.amountIn ?? 0n),
        ...(verdict === "unknown" ? {} : { quoted: "100", simulated: verdict === "clean" ? "100" : "82" }),
        reason,
      });
    }
    return out;
  };
  return { probe, calls };
}

const base = { tokenIn: WETH, tokenOut: USDC, amount: "1000000000000000", chainId: 8453 };

describe("live check maths", () => {
  test("gap in basis points, positive when paid less", () => {
    expect(gapBps(100n, 82n)).toBe(1800);
    expect(gapBps(100n, 100n)).toBe(0);
    expect(gapBps(0n, 0n)).toBe(0);
  });

  test("0.1 bps tolerance", () => {
    expect(classify(1_000_000n, 999_990n)).toBe("clean"); // exactly 0.1 bps
    expect(classify(1_000_000n, 999_989n)).toBe("flagged");
    expect(classify(1_000_000n, 1_000_100n)).toBe("clean"); // paid more than quoted
  });

  test("pool key is sorted and direction follows tokenIn", () => {
    const { key, zeroForOne } = sortKey({ tokenIn: WETH, tokenOut: ETH, fee: 0, tickSpacing: 1, hooks: UNKNOWN_HOOK });
    expect(key.currency0).toBe(ETH);
    expect(key.currency1).toBe(WETH);
    expect(zeroForOne).toBe(false);
  });

  test("permission bits: only return-delta hooks can change swap amounts", () => {
    expect(canChangeSwapAmounts(UNKNOWN_HOOK)).toBe(true); // ...6888: beforeSwapReturnsDelta
    expect(canChangeSwapAmounts("0x0000000000000000000000000000000000000080")).toBe(false); // beforeSwap only
  });
});

describe("Trading API route steps", () => {
  test("parses each split's v4 steps with the first step's amountIn", async () => {
    const route = await tradingApiQuote({
      endpoint: "https://example.invalid",
      apiKey: KEY,
      chainId: 8453,
      tokenIn: WETH,
      tokenOut: USDC,
      amountIn: 10n ** 15n,
      swapper: ETH,
      fetchImpl: fetchFor(UNKNOWN_HOOK),
    });
    expect(route.splits).toHaveLength(1);
    expect(route.splits[0]).toHaveLength(2);
    expect(route.splits[0][0]).toMatchObject({ fee: 0, tickSpacing: 1, amountIn: 10n ** 15n });
    expect(route.splits[0][1].amountIn).toBeUndefined();
  });
});

describe("safe_quote with the live check", () => {
  test("a hook with no record that passes live is clean, not unverified", async () => {
    const { probe, calls } = probeReturning("clean", "a normal swap was paid what the quote promised");
    const { text, json } = await safeQuoteTool(base, { apiKey: KEY, fetchImpl: fetchFor(UNKNOWN_HOOK), probe });
    expect(calls).toHaveLength(1);
    expect(json.overall).toBe("clean");
    const hook = (json.hooks as any[]).find((h) => h.hook.toLowerCase() === UNKNOWN_HOOK);
    expect(hook.verdict).toBe("clean");
    expect(hook.live.verdict).toBe("clean");
    expect(json.liveCaveat).toBeDefined();
    expect(text).toContain("live check");
    expect(text).toContain("not the on-chain ShortfallProof");
  });

  test("a hook that pays less live is flagged", async () => {
    const { probe } = probeReturning("flagged", "a normal swap was paid 1800 bps less than the quote");
    const { json } = await safeQuoteTool(base, { apiKey: KEY, fetchImpl: fetchFor(UNKNOWN_HOOK), probe });
    expect(json.overall).toBe("flagged");
    expect(String(json.advice)).toStartWith("Do not take this route");
  });

  test("a recorded-clean hook that pays less live is flagged", async () => {
    const { probe } = probeReturning("flagged");
    const { json } = await safeQuoteTool(base, { apiKey: KEY, fetchImpl: fetchFor(BASE_CLEAN), probe });
    expect(json.overall).toBe("flagged");
  });

  test("a live check that cannot run leaves the hook unverified, with the reason", async () => {
    const { probe } = probeReturning("unknown", "simulated swap reverted inside the pool or hook");
    const { json } = await safeQuoteTool(base, { apiKey: KEY, fetchImpl: fetchFor(UNKNOWN_HOOK), probe });
    expect(json.overall).toBe("unverified");
    expect(String(json.advice)).toContain("simulated swap reverted inside the pool or hook");
  });

  test("a live check that throws keeps the recorded verdict", async () => {
    const probe = async () => {
      throw new Error("rpc down");
    };
    const { json } = await safeQuoteTool(base, { apiKey: KEY, fetchImpl: fetchFor(UNKNOWN_HOOK), probe });
    expect(json.overall).toBe("unverified");
  });
});
