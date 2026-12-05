import { describe, expect, test } from "bun:test";
import { checkUniswapRoute, createQuoteFn, tradingApiQuote } from "../src/quote";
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

    const { amountOut } = await tradingApiQuote({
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

  test("per-pool quotes always come from the on-chain quoter", async () => {
    const { deployment, chain } = fixture();
    const pool = poolByLabel(deployment, "disclosed-fee");
    const result = await createQuoteFn({ chain })(pool, true, 10n ** 18n);
    expect(result.source).toBe("onchain");
    expect(result.amountOut).toBe(997_000_000_000_000_000n);
  });

  test("parses the hooks on Uniswap's route and flags the bad ones", async () => {
    const { deployment, chain } = fixture();
    const pool = poolByLabel(deployment, "disclosed-fee");
    const bad = "0x191339C561F3cd9e05e71C235859467F3d544044";
    const zero = "0x0000000000000000000000000000000000000000";
    const fetchImpl = (async () =>
      jsonResponse({
        quote: {
          output: { amount: "900" },
          routeString: "[v4] ...",
          route: [[{ type: "v4-pool", hooks: zero }, { type: "v4-pool", hooks: bad }]],
        },
      })) as unknown as typeof fetch;
    const check = await checkUniswapRoute({
      endpoint: "https://trade-api.example/v1",
      apiKey: "k",
      chainId: 11155111,
      tokenIn: pool.currency0,
      tokenOut: pool.currency1,
      amountIn: 1n,
      swapper: chain.account(),
      fetchImpl,
      verdictFor: async (hook) => (hook === bad ? "flagged" : "clean"),
    });
    expect(check.route.amountOut).toBe(900n);
    expect(check.route.hooks).toEqual([zero, bad]);
    expect(check.verdicts).toEqual([
      { hook: zero, verdict: "clean" },
      { hook: bad, verdict: "flagged" },
    ]);
    expect(check.overall).toBe("flagged");
  });

  test("a never-seen hook or an empty route is unverified, not clean", async () => {
    const { deployment, chain } = fixture();
    const pool = poolByLabel(deployment, "disclosed-fee");
    const base = {
      endpoint: "https://trade-api.example/v1",
      apiKey: "k",
      chainId: 11155111,
      tokenIn: pool.currency0,
      tokenOut: pool.currency1,
      amountIn: 1n,
      swapper: chain.account(),
    };
    const unseen = "0x1111111111111111111111111111111111111111";
    const withHook = (async () =>
      jsonResponse({ quote: { output: { amount: "1" }, route: [[{ type: "v4-pool", hooks: unseen }]] } })) as unknown as typeof fetch;
    const noLegs = (async () => jsonResponse({ quote: { output: { amount: "1" }, route: [] } })) as unknown as typeof fetch;
    expect((await checkUniswapRoute({ ...base, fetchImpl: withHook, verdictFor: async () => "unknown" })).overall).toBe("unverified");
    expect((await checkUniswapRoute({ ...base, fetchImpl: noLegs, verdictFor: async () => "clean" })).overall).toBe("unverified");
  });

  test("an API error surfaces instead of a made-up route", async () => {
    const { deployment, chain } = fixture();
    const pool = poolByLabel(deployment, "disclosed-fee");
    const fetchImpl = (async () => new Response("rate limited", { status: 429 })) as unknown as typeof fetch;
    await expect(
      checkUniswapRoute({
        endpoint: "https://trade-api.example/v1",
        apiKey: "k",
        chainId: 11155111,
        tokenIn: pool.currency0,
        tokenOut: pool.currency1,
        amountIn: 1n,
        swapper: chain.account(),
        fetchImpl,
        verdictFor: async () => "clean",
      }),
    ).rejects.toThrow(/429/);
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
