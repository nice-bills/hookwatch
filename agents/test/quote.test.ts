import { describe, expect, test } from "bun:test";
import { createQuoteFn, tradingApiQuote } from "../src/quote";
import { fixture, poolByLabel } from "./helpers";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("price quotes", () => {
  test("POSTs the Uniswap Trading API quote shape and parses the output amount", async () => {
    const { deployment, chain } = fixture();
    const pool = poolByLabel(deployment, "disclosed-fee");
    let seen: { url: string; init: RequestInit } | undefined;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return jsonResponse({ quote: { output: { amount: "12345" } } });
    }) as unknown as typeof fetch;

    const amountOut = await tradingApiQuote({
      endpoint: "https://trade-api.example/v1/",
      apiKey: "test-key",
      chainId: 11155111,
      tokenIn: pool.currency0,
      tokenOut: pool.currency1,
      amountIn: 100n,
      swapper: chain.account(),
      fetchImpl,
    });

    expect(amountOut).toBe(12345n);
    expect(seen!.url).toBe("https://trade-api.example/v1/quote");
    expect((seen!.init.headers as Record<string, string>)["x-api-key"]).toBe("test-key");
    const body = JSON.parse(String(seen!.init.body));
    expect(body.amount).toBe("100");
    expect(body.type).toBe("EXACT_INPUT");
    expect(body.tokenInChainId).toBe(11155111);
  });

  test("falls back to the on-chain quoter when the Trading API errors", async () => {
    const { deployment, chain } = fixture();
    const pool = poolByLabel(deployment, "disclosed-fee");
    const fetchImpl = (async () => new Response("rate limited", { status: 429 })) as unknown as typeof fetch;
    const quote = createQuoteFn({
      chain,
      tradingApiUrl: "https://trade-api.example/v1",
      apiKey: "test-key",
      chainId: 11155111,
      swapper: chain.account(),
      fetchImpl,
    });

    const result = await quote(pool, true, 10n ** 18n);
    expect(result.source).toBe("onchain");
    expect(result.amountOut).toBe(997_000_000_000_000_000n);
    expect(result.note).toContain("Trading API failed");
  });

  test("uses the Trading API when a key is configured", async () => {
    const { deployment, chain } = fixture();
    const pool = poolByLabel(deployment, "disclosed-fee");
    const fetchImpl = (async () => jsonResponse({ quote: { outputAmount: "777" } })) as unknown as typeof fetch;
    const quote = createQuoteFn({
      chain,
      tradingApiUrl: "https://trade-api.example/v1",
      apiKey: "test-key",
      chainId: 11155111,
      swapper: chain.account(),
      fetchImpl,
    });
    expect((await quote(pool, true, 10n ** 18n)).amountOut).toBe(777n);
    expect((await quote(pool, true, 10n ** 18n)).source).toBe("trading-api");
  });

  test("without a key no network call happens", async () => {
    const { deployment, chain } = fixture();
    const pool = poolByLabel(deployment, "disclosed-fee");
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const quote = createQuoteFn({
      chain,
      tradingApiUrl: "https://trade-api.example/v1",
      chainId: 11155111,
      swapper: chain.account(),
      fetchImpl,
    });
    const result = await quote(pool, true, 10n ** 18n);
    expect(called).toBe(false);
    expect(result.source).toBe("onchain");
    expect(result.amountOut).toBe(997_000_000_000_000_000n);
  });

  test("an API response without an amount is an error, not a guess", async () => {
    const { deployment, chain } = fixture();
    const pool = poolByLabel(deployment, "disclosed-fee");
    const fetchImpl = (async () => jsonResponse({ quote: {} })) as unknown as typeof fetch;
    await expect(
      tradingApiQuote({
        endpoint: "https://trade-api.example/v1",
        apiKey: "k",
        chainId: 11155111,
        tokenIn: pool.currency0,
        tokenOut: pool.currency1,
        amountIn: 1n,
        swapper: chain.account(),
        fetchImpl,
      }),
    ).rejects.toThrow(/no output amount/);
  });
});
