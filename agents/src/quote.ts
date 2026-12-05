import type { Address } from "viem";
import type { ChainClient, Pool } from "./types";

export type QuoteSource = "trading-api" | "onchain";

export type QuoteResult = {
  amountOut: bigint;
  source: QuoteSource;
  /** Set when the Trading API failed and the on-chain quoter was used instead. */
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

/**
 * POST {tradingApi}/quote. Uniswap's response wraps the amount in a few possible
 * places across API versions, so the parser is tolerant; it never guesses a price.
 */
export async function tradingApiQuote(args: TradingApiQuoteArgs): Promise<bigint> {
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
  return BigInt(amount);
}

export type CreateQuoteFnOptions = {
  chain: ChainClient;
  tradingApiUrl: string;
  apiKey?: string;
  chainId: number;
  swapper: Address;
  fetchImpl?: typeof fetch;
};

/**
 * The trader's price source: Uniswap Trading API when UNISWAP_API_KEY is set,
 * otherwise (or after an API error) the on-chain V4Quoter through the chain client.
 */
export function createQuoteFn(opts: CreateQuoteFnOptions): QuoteFn {
  return async (pool, zeroForOne, amountIn) => {
    if (opts.apiKey) {
      try {
        const amountOut = await tradingApiQuote({
          endpoint: opts.tradingApiUrl,
          apiKey: opts.apiKey,
          chainId: opts.chainId,
          tokenIn: zeroForOne ? pool.currency0 : pool.currency1,
          tokenOut: zeroForOne ? pool.currency1 : pool.currency0,
          amountIn,
          swapper: opts.swapper,
          fetchImpl: opts.fetchImpl,
        });
        return { amountOut, source: "trading-api" };
      } catch (error) {
        const amountOut = await opts.chain.quote(pool, zeroForOne, amountIn);
        return {
          amountOut,
          source: "onchain",
          note: `Trading API failed (${(error as Error).message}); used V4Quoter`,
        };
      }
    }
    const amountOut = await opts.chain.quote(pool, zeroForOne, amountIn);
    return { amountOut, source: "onchain" };
  };
}
