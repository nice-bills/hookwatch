import type { Address } from "viem";
import type { V4Leg } from "./probe.js";

/**
 * The Uniswap Trading API quote path, copied from `agents/src/quote.ts` so the
 * MCP package stays standalone. `safe_quote` asks Uniswap for its own best route,
 * then runs every v4 hook on that route through Hook Radar before trusting it.
 */

export type TradingApiQuoteArgs = {
  endpoint: string;
  apiKey: string;
  chainId: number;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  swapper: Address;
  fetchImpl?: typeof fetch;
};

export type TradingApiRoute = {
  amountOut: bigint;
  /** Every v4 hook Uniswap's route passes through (zero address = a pool with no hook). */
  hooks: Address[];
  /** Uniswap's human-readable route, e.g. "[v4] 100.00% = [0.3%] [60] [0x00..] 0x3eab..". */
  routeString?: string;
  /** Each split's v4 steps in order, for the live check (a split is dropped when not parsed). */
  splits: V4Leg[][];
};

export type RouteHookVerdict = "flagged" | "clean" | "unknown";

/**
 * POST {tradingApi}/quote. Uniswap's response wraps the amount in a few possible
 * places across API versions, so the parser is tolerant; it never guesses a price.
 */
export async function tradingApiQuote(args: TradingApiQuoteArgs): Promise<TradingApiRoute> {
  const fetchImpl = args.fetchImpl ?? fetch;
  const url = `${args.endpoint.replace(/\/+$/, "")}/quote`;
  const body = {
    tokenIn: args.tokenIn,
    tokenOut: args.tokenOut,
    tokenInChainId: args.chainId,
    tokenOutChainId: args.chainId,
    amount: args.amountIn.toString(),
    swapper: args.swapper,
    type: "EXACT_INPUT",
    routingPreference: "BEST_PRICE",
    protocols: ["V4"],
  };
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": args.apiKey,
      "x-universal-router-version": "2.0",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Trading API ${response.status}: ${text.slice(0, 200)}`);
  }
  const json = (await response.json()) as Record<string, any>;
  const amount =
    json?.quote?.output?.amount ??
    json?.quote?.outputAmount ??
    json?.output?.amount ??
    json?.quote?.amountOut;
  if (amount === undefined || amount === null) {
    throw new Error("Trading API response had no output amount");
  }
  const hooks: Address[] = [];
  const legs: any[] = Array.isArray(json?.quote?.route) ? json.quote.route.flat() : [];
  for (const leg of legs) {
    const hook = leg?.hooks ?? leg?.poolKey?.hooks;
    if (leg?.type === "v4-pool" && typeof hook === "string" && !hooks.includes(hook as Address)) {
      hooks.push(hook as Address);
    }
  }
  const splits: V4Leg[][] = [];
  for (const split of Array.isArray(json?.quote?.route) ? json.quote.route : []) {
    const steps: V4Leg[] = [];
    for (const leg of Array.isArray(split) ? split : []) {
      const hook = leg?.hooks ?? leg?.poolKey?.hooks;
      const tokenIn = leg?.tokenIn?.address;
      const tokenOut = leg?.tokenOut?.address;
      if (leg?.type !== "v4-pool" || typeof hook !== "string" || !tokenIn || !tokenOut) {
        steps.length = 0;
        break;
      }
      steps.push({
        tokenIn,
        tokenOut,
        fee: Number(leg.fee),
        tickSpacing: Number(leg.tickSpacing),
        hooks: hook as Address,
        ...(leg.amountIn !== undefined ? { amountIn: BigInt(leg.amountIn) } : {}),
      });
    }
    if (steps.length > 0 && steps[0].amountIn !== undefined) splits.push(steps);
  }
  return { amountOut: BigInt(amount), hooks, routeString: json?.quote?.routeString, splits };
}

export type UniswapRouteCheck = {
  route: TradingApiRoute;
  /** Hook Radar's verdict per hook on Uniswap's route (the zero address = no hook). */
  verdicts: { hook: Address; verdict: RouteHookVerdict }[];
  /**
   * "flagged" if any hook on the route is flagged, "unverified" if the route has no
   * parsed v4 legs or any hook Hook Radar has never seen, otherwise "clean".
   */
  overall: "flagged" | "unverified" | "clean";
};

/**
 * Ask Uniswap's Trading API for its own best route, then run every hook on that route
 * through Hook Radar. This is the guard an agent puts in front of the Trading API, run
 * before it signs anything: a flagged hook on Uniswap's route is a reason not to take it.
 */
export async function checkUniswapRoute(
  args: TradingApiQuoteArgs & { verdictFor: (hook: Address) => Promise<RouteHookVerdict> },
): Promise<UniswapRouteCheck> {
  const route = await tradingApiQuote(args);
  const verdicts: UniswapRouteCheck["verdicts"] = [];
  for (const hook of route.hooks) {
    const verdict: RouteHookVerdict = /^0x0{40}$/i.test(hook) ? "clean" : await args.verdictFor(hook);
    verdicts.push({ hook, verdict });
  }
  const overall =
    verdicts.some((v) => v.verdict === "flagged")
      ? "flagged"
      : verdicts.length === 0 || verdicts.some((v) => v.verdict === "unknown")
        ? "unverified"
        : "clean";
  return { route, verdicts, overall };
}
