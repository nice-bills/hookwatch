import { describe, expect, test } from "bun:test";
import { decodeFunctionData, type Address, type PublicClient } from "viem";
import { erc20Abi, hookWatchAbi } from "@hookwatch/sdk";
import { UserInputError } from "../src/tools.js";
import {
  DEMO_FAUCET,
  DEMO_TOKENS,
  MAX_WHOLE_TOKENS,
  PROTECT_MODE,
  SWAP_ROUTER,
  faucetAbi,
  prepareSwapTool,
  type PrepareSwapDeps,
} from "../src/prepare-swap.js";

/**
 * Offline: find_route is replaced by a fixed result, the V4Quoter read by a fixed quote, and
 * the Sepolia RPC client by a recorder. No network, no keys.
 */
const HWETH = DEMO_TOKENS.hwETH;
const HWUSD = DEMO_TOKENS.hwUSD;
const WALLET = "0x1111111111111111111111111111111111111111" as Address;
const ONE = 10n ** 18n;
const QUOTED = 990_000_000_000_000_000n;

const POOL = {
  label: "no hook",
  hooks: "0x0000000000000000000000000000000000000000" as Address,
  pool: {
    currency0: HWETH,
    currency1: HWUSD,
    fee: 3000,
    tickSpacing: 60,
    hooks: "0x0000000000000000000000000000000000000000" as Address,
  },
  verdict: "clean",
  tier: "recorded",
};

type RouteResult = { text: string; json: Record<string, unknown> };

/** A find_route stand-in with a fixed best candidate (null = nothing clean). */
function fakeRoute(best: Record<string, unknown> | null = POOL, advice = "Swap through the no hook pool.") {
  const calls: unknown[] = [];
  const findRoute = (async (input: unknown) => {
    calls.push(input);
    return { text: "Best pool: no hook.", json: { chain: "sepolia", best, advice } } satisfies RouteResult;
  }) as unknown as NonNullable<PrepareSwapDeps["findRoute"]>;
  return { findRoute, calls };
}

type Read = { functionName: string; address: string };

/** Records each readContract call and answers allowance/balance from the fixture. */
function fakeClient(values: { allowance?: bigint; balance?: bigint } = {}) {
  const reads: Read[] = [];
  const client = {
    readContract: async (args: { address: string; functionName: string }) => {
      reads.push({ functionName: args.functionName, address: args.address });
      if (args.functionName === "allowance") return values.allowance ?? 0n;
      if (args.functionName === "balanceOf") return values.balance ?? 0n;
      throw new Error(`unexpected read ${args.functionName}`);
    },
  } as unknown as Pick<PublicClient, "readContract">;
  return { client, reads };
}

function deps(
  options: {
    route?: Record<string, unknown> | null;
    allowance?: bigint;
    balance?: bigint;
    quote?: bigint;
  } = {},
): PrepareSwapDeps {
  const route = fakeRoute(options.route === undefined ? POOL : options.route);
  const client = fakeClient({ allowance: options.allowance, balance: options.balance });
  return {
    findRoute: route.findRoute,
    publicClient: client.client,
    quote: async () => options.quote ?? QUOTED,
  };
}

function swapArgs(result: { json: Record<string, unknown> }) {
  const steps = result.json.steps as Array<{ label: string; to: Address; data: `0x${string}` }>;
  const swap = steps[steps.length - 1]!;
  return {
    steps,
    swap,
    decoded: decodeFunctionData({ abi: hookWatchAbi, data: swap.data }),
  };
}

describe("prepare_swap validation (offline)", () => {
  test("refuses when no pool is clean (flagged-only or unrankable)", async () => {
    const error = await prepareSwapTool(
      { tokenIn: HWETH, tokenOut: HWUSD, amount: "1" },
      deps({ route: null }),
    ).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(UserInputError);
    expect(String(error)).toContain("No clean pool to swap through");
  });

  test("refuses a flagged best candidate even if find_route returned one", async () => {
    const error = await prepareSwapTool(
      { tokenIn: HWETH, tokenOut: HWUSD, amount: "1" },
      deps({ route: { ...POOL, verdict: "flagged" } }),
    ).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(UserInputError);
    expect(String(error)).toContain("flagged");
  });

  test("refuses tokens that are not the Sepolia demo pair", async () => {
    const stranger = "0x00000000000000000000000000000000000000aa";
    for (const input of [
      { tokenIn: stranger, tokenOut: HWUSD, amount: "1" },
      { tokenIn: HWETH, tokenOut: stranger, amount: "1" },
    ]) {
      const error = await prepareSwapTool(input, deps()).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(UserInputError);
      expect(String(error)).toContain("demo tokens");
    }
  });

  test("caps the amount at 5 tokens and rejects junk", async () => {
    expect(MAX_WHOLE_TOKENS).toBe(5n);
    for (const amount of ["6", "5.000000000000000001", "0", "-1", "abc", ""]) {
      const error = await prepareSwapTool(
        { tokenIn: HWETH, tokenOut: HWUSD, amount },
        deps({ allowance: ONE }),
      ).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(UserInputError);
    }
    const five = await prepareSwapTool(
      { tokenIn: HWETH, tokenOut: HWUSD, amount: "5" },
      deps({ allowance: ONE }),
    );
    expect(five.json.amountIn).toBe((5n * ONE).toString());
  });

  test("accepts a fractional whole-token amount", async () => {
    const result = await prepareSwapTool(
      { tokenIn: HWETH, tokenOut: HWUSD, amount: "0.5" },
      deps({ allowance: ONE }),
    );
    expect(result.json.amountIn).toBe((ONE / 2n).toString());
  });

  test("rejects a malformed wallet", async () => {
    const error = await prepareSwapTool(
      { tokenIn: HWETH, tokenOut: HWUSD, amount: "1", wallet: "0x1234" },
      deps(),
    ).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(UserInputError);
    expect(String(error)).toContain("wallet");
  });
});

describe("prepare_swap steps (offline)", () => {
  test("adds the approve step only when the allowance is below amountIn", async () => {
    const covered = await prepareSwapTool(
      { tokenIn: HWETH, tokenOut: HWUSD, amount: "1", wallet: WALLET },
      deps({ allowance: ONE, balance: ONE }),
    );
    expect(covered.json.steps as unknown[]).toHaveLength(1);
    const low = await prepareSwapTool(
      { tokenIn: HWETH, tokenOut: HWUSD, amount: "1", wallet: WALLET },
      deps({ allowance: 0n, balance: ONE }),
    );
    const steps = low.json.steps as Array<{ label: string; to: Address; data: `0x${string}`; value: string }>;
    expect(steps).toHaveLength(2);
    expect(steps[0]!.to).toBe(HWETH);
    expect(steps[0]!.value).toBe("0");
    expect(steps[0]!.label.toLowerCase()).toContain("approve");
    expect(decodeFunctionData({ abi: erc20Abi, data: steps[0]!.data })).toEqual({
      functionName: "approve",
      args: [SWAP_ROUTER, ONE],
    });
    // The swap is last, always.
    expect(steps[1]!.to).toBe(SWAP_ROUTER);
  });

  test("adds the faucet claim first only when the wallet balance is short", async () => {
    const short = await prepareSwapTool(
      { tokenIn: HWETH, tokenOut: HWUSD, amount: "1", wallet: WALLET },
      deps({ allowance: ONE, balance: 0n }),
    );
    const steps = short.json.steps as Array<{ label: string; to: Address; data: `0x${string}`; value: string }>;
    expect(steps).toHaveLength(2);
    expect(steps[0]!.to).toBe(DEMO_FAUCET);
    expect(steps[0]!.value).toBe("0");
    expect(steps[0]!.label.toLowerCase()).toContain("faucet");
    expect(decodeFunctionData({ abi: faucetAbi, data: steps[0]!.data }).functionName).toBe("claim");
    expect(steps[1]!.to).toBe(SWAP_ROUTER);

    const funded = await prepareSwapTool(
      { tokenIn: HWETH, tokenOut: HWUSD, amount: "1", wallet: WALLET },
      deps({ allowance: ONE, balance: ONE }),
    );
    const fundedSteps = funded.json.steps as Array<{ to: Address }>;
    expect(fundedSteps.some((step) => step.to === DEMO_FAUCET)).toBe(false);
  });

  test("without a wallet it reads nothing and offers the approval", async () => {
    const client = fakeClient();
    const result = await prepareSwapTool(
      { tokenIn: HWETH, tokenOut: HWUSD, amount: "1" },
      { findRoute: fakeRoute().findRoute, publicClient: client.client, quote: async () => QUOTED },
    );
    expect(client.reads).toEqual([]);
    expect(result.json.wallet).toBeNull();
    const steps = result.json.steps as Array<{ to: Address }>;
    expect(steps).toHaveLength(2);
    expect(steps[0]!.to).toBe(HWETH);
    expect(steps[1]!.to).toBe(SWAP_ROUTER);
  });

  test("returns the Sepolia swap card and guards the swap with mode 1 and minOut = quoted * 99 / 100", async () => {
    const result = await prepareSwapTool(
      { tokenIn: HWETH, tokenOut: HWUSD, amount: "1", wallet: WALLET },
      deps({ allowance: 0n, balance: ONE }),
    );
    expect(result.json.chainId).toBe(11155111);
    expect(result.json.router).toBe(SWAP_ROUTER);
    expect(result.json.poolKey).toEqual(POOL.pool);
    expect(result.json.zeroForOne).toBe(true);
    expect(result.json.amountIn).toBe(ONE.toString());
    expect(result.json.quotedOut).toBe(QUOTED.toString());
    expect(result.json.minOut).toBe(((QUOTED * 99n) / 100n).toString());
    expect(result.json.mode).toBe(1);
    expect(result.json.wallet).toBe(WALLET);

    const { decoded, swap } = swapArgs(result);
    expect(swap.to).toBe(SWAP_ROUTER);
    expect(decoded.functionName).toBe("guardedSwap");
    expect(decoded.args).toEqual([
      {
        currency0: HWETH,
        currency1: HWUSD,
        fee: 3000,
        tickSpacing: 60,
        hooks: "0x0000000000000000000000000000000000000000",
      },
      true,
      ONE,
      (QUOTED * 99n) / 100n,
      PROTECT_MODE,
      "0x",
    ]);
    for (const step of (result.json.steps as Array<{ value: string }>)) {
      expect(step.value).toBe("0");
    }
  });

  test("prepares hwUSD as input with zeroForOne false", async () => {
    const result = await prepareSwapTool(
      { tokenIn: HWUSD, tokenOut: HWETH, amount: "1", wallet: WALLET },
      deps({ allowance: ONE, balance: ONE }),
    );
    expect(result.json.zeroForOne).toBe(false);
    const { decoded } = swapArgs(result);
    expect(decoded.args[1]).toBe(false);
  });
});
