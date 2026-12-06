import { describe, expect, test } from "bun:test";
import type { Address, PublicClient } from "viem";
import type { HookStatus } from "@hookwatch/sdk";
import type { LiveVerdict, ProbeStepResult, V4Leg } from "../src/probe.js";
import type { HookReputation } from "../src/reputation.js";
import { ZERO_ADDRESS, type RegistrySnapshot } from "../src/registry.js";
import { UserInputError, aboutTool, safeQuoteTool } from "../src/tools.js";
import { findRouteTool, type RoutePool } from "../src/find-route.js";
import { DEMO_TOKENS, prepareSwapTool } from "../src/prepare-swap.js";

/**
 * Offline: the pool read, recorded verdict, live probe, RPC client, quote and Trading API
 * fetch are all injected. No network, no keys.
 */
const HWETH = DEMO_TOKENS.hwETH;
const HWUSD = DEMO_TOKENS.hwUSD;
const ONE = 10n ** 18n;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const WALLET = "0x1111111111111111111111111111111111111111" as Address;

const POOLS: RoutePool[] = [
  { label: "no hook", currency0: HWETH, currency1: HWUSD, fee: 3000, tickSpacing: 60, hooks: ZERO },
];

const EMPTY_REGISTRY: RegistrySnapshot = {
  address: ZERO_ADDRESS,
  deployed: false,
  entries: [],
  pools: new Map(),
};

const CLEAN_RECORD: HookReputation = {
  status: "clean",
  cleanTrades: 1,
  shortfalls: 0,
  worstGapBps: 0,
  lastProof: null,
};

function routeDeps(seen: { tokenIn?: string }[] = []) {
  return {
    readPools: async () => POOLS,
    checkHook: async (hook: Address): Promise<{ status: HookStatus; ensName: string }> => {
      seen.push({ tokenIn: hook });
      return { status: "clean", ensName: `${hook.slice(2).toLowerCase()}.hooks.hookwatch.eth` };
    },
    reputation: async (): Promise<HookReputation | null> => CLEAN_RECORD,
    registry: async () => EMPTY_REGISTRY,
    probe: async (
      _chainId: number,
      leg: V4Leg,
      amountIn: bigint,
    ): Promise<ProbeStepResult> => ({
      block: "100",
      amountIn: amountIn.toString(),
      simulated: "997000",
      verdict: "clean" as LiveVerdict,
      reason: "a normal swap was paid what the quote promised",
    }),
  };
}

describe("demo token symbols on find_route (offline)", () => {
  test("accepts hwETH / hwUSD case-insensitively and turns a small amount into whole tokens", async () => {
    const { json } = await findRouteTool(
      { tokenIn: "hweth", tokenOut: "HWUSD", amount: "1" },
      routeDeps(),
    );
    expect(json.tokenIn).toBe(HWETH);
    expect(json.tokenOut).toBe(HWUSD);
    expect(json.amountIn).toBe(ONE.toString());

    const half = await findRouteTool(
      { tokenIn: "hwETH", tokenOut: "hwUSD", amount: "0.5" },
      routeDeps(),
    );
    expect(half.json.amountIn).toBe((ONE / 2n).toString());
  });

  test("a large integer with a symbol stays raw units (prepare_swap's shape)", async () => {
    const { json } = await findRouteTool(
      { tokenIn: "hwETH", tokenOut: "hwUSD", amount: ONE.toString() },
      routeDeps(),
    );
    expect(json.amountIn).toBe(ONE.toString());
  });

  test("rejects unknown symbols with a friendly error", async () => {
    const error = await findRouteTool(
      { tokenIn: "dai", tokenOut: "hwUSD", amount: "1" },
      routeDeps(),
    ).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(UserInputError);
    expect(String(error)).toContain("hwETH");
    expect(String(error)).toContain("hwUSD");
  });
});

describe("demo token symbols on prepare_swap (offline)", () => {
  test("hands the addresses to find_route and prepares half a token", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const client = {
      readContract: async () => ONE,
    } as unknown as Pick<PublicClient, "readContract">;
    const result = await prepareSwapTool(
      { tokenIn: "hweth", tokenOut: "HWUSD", amount: "0.5", wallet: WALLET },
      {
        findRoute: (async (input: Record<string, unknown>) => {
          seen.push(input);
          return {
            text: "Best pool: no hook.",
            json: {
              best: {
                label: "no hook",
                hooks: ZERO,
                verdict: "clean",
                tier: "recorded",
                pool: { currency0: HWETH, currency1: HWUSD, fee: 3000, tickSpacing: 60, hooks: ZERO },
              },
              advice: "Swap through the no hook pool.",
            },
          };
        }) as never,
        publicClient: client,
        quote: async () => ONE,
      },
    );
    expect(seen[0]!.tokenIn).toBe(HWETH);
    expect(seen[0]!.tokenOut).toBe(HWUSD);
    expect(result.json.amountIn).toBe((ONE / 2n).toString());
    expect(result.text).toContain("0.5 hwETH");
    expect(result.text).toContain("hwUSD");
  });
});

describe("demo token symbols on safe_quote (offline)", () => {
  test("sends the addresses to the Trading API when given symbols", async () => {
    let body: Record<string, unknown> | undefined;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({
          quote: {
            output: { amount: "900" },
            routeString: "[v4] 100.00% = [0.3%] [60] " + ZERO,
            route: [[{ type: "v4-pool", hooks: ZERO }]],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const { json } = await safeQuoteTool(
      { tokenIn: "hweth", tokenOut: "HWUSD", amount: "1000", chainId: 11155111 },
      { apiKey: "test-key", fetchImpl, probe: async () => new Map() },
    );
    expect(json.tokenIn).toBe(HWETH);
    expect(json.tokenOut).toBe(HWUSD);
    expect(body!.tokenIn).toBe(HWETH);
    expect(body!.tokenOut).toBe(HWUSD);
  });

  test("about() lists the demo tokens with addresses and 18 decimals", () => {
    const { text, json } = aboutTool();
    const tokens = json.demoTokens as Array<{ symbol: string; address: string; decimals: number }>;
    expect(tokens).toHaveLength(2);
    expect(tokens).toContainEqual(
      expect.objectContaining({ symbol: "hwETH", address: HWETH, decimals: 18 }),
    );
    expect(tokens).toContainEqual(
      expect.objectContaining({ symbol: "hwUSD", address: HWUSD, decimals: 18 }),
    );
    expect(text).toContain(`hwETH ${HWETH}`);
    expect(text).toContain("×1e18");
  });
});
