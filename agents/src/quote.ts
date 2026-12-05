import type { Address } from "viem";
import type { ChainClient, Pool } from "./types";

export type QuoteSource = "onchain";

export type QuoteResult = {
  amountOut: bigint;
  source: QuoteSource;
  /** Extra context, e.g. "quote reverted". */
  note?: string;
};

export type QuoteFn = (pool: Pool, zeroForOne: boolean, amountIn: bigint) => Promise<QuoteResult>;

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
};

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
  return { amountOut: BigInt(amount), hooks, routeString: json?.quote?.routeString };
}

export type CreateQuoteFnOptions = {
  chain: ChainClient;
};

/**
 * Per-pool price source for ranking: always the on-chain V4Quoter, pool by pool.
 * The Trading API returns Uniswap's best route across all pools, so it cannot price
 * one specific pool; it is used as a cross-check instead (see checkUniswapRoute).
 */
export function createQuoteFn(opts: CreateQuoteFnOptions): QuoteFn {
  return async (pool, zeroForOne, amountIn) => {
    const amountOut = await opts.chain.quote(pool, zeroForOne, amountIn);
    return { amountOut, source: "onchain" };
  };
}

export type HookVerdict = "flagged" | "clean" | "unknown";

export type UniswapRouteCheck = {
  route: TradingApiRoute;
  /** Hook Watch's verdict per hook on Uniswap's route (the zero address = no hook). */
  verdicts: { hook: Address; verdict: HookVerdict }[];
  /**
   * "flagged" if any hook on the route is flagged, "unverified" if the route has no
   * parsed v4 legs or any hook Hook Watch has never seen, otherwise "clean".
   */
  overall: "flagged" | "unverified" | "clean";
};

/**
 * Ask Uniswap's Trading API for its own best route, then run every hook on that route
 * through Hook Watch. This is the guard an agent puts in front of the Trading API, run
 * before it signs anything: a flagged hook on Uniswap's route is a reason not to take it.
 */
export async function checkUniswapRoute(
  args: TradingApiQuoteArgs & { verdictFor: (hook: Address) => Promise<HookVerdict> },
): Promise<UniswapRouteCheck> {
  const route = await tradingApiQuote(args);
  const verdicts: UniswapRouteCheck["verdicts"] = [];
  for (const hook of route.hooks) {
    const verdict: HookVerdict = /^0x0{40}$/i.test(hook) ? "clean" : await args.verdictFor(hook);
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
