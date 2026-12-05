import { afterEach, describe, expect, test } from "bun:test";
import { UserInputError, safeQuoteTool } from "../src/tools.js";

// No key, no network: every test injects `fetchImpl` or patches `globalThis.fetch`.
const KEY = "test-uniswap-key-not-real";

const TOKEN_IN = "0x0000000000000000000000000000000000000001";
const TOKEN_OUT = "0x0000000000000000000000000000000000000002";
const HOOK = "0x191339C561F3cd9e05e71C235859467F3d544044";
const ZERO = "0x0000000000000000000000000000000000000000";
// A hook with a pool-level `clean` replay in mcp/data/base-scan.json.
const BASE_CLEAN = "0x1270d979f91947a8ec8ab58094f1e3270ff300cc";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function quoteBody(hooks: string[], amount = "900") {
  return {
    quote: {
      output: { amount },
      routeString: "[v4] 100.00% = [0.3%] [60] " + hooks.join(" → "),
      route: [hooks.map((hook) => ({ type: "v4-pool", hooks: hook }))],
    },
  };
}

function clearKey() {
  delete process.env.UNISWAP_API_KEY;
}

afterEach(() => {
  clearKey();
});

describe("safe_quote (offline, mocked fetch)", () => {
  test("is disabled without UNISWAP_API_KEY, with the exact message", async () => {
    clearKey();
    const { text, json } = await safeQuoteTool({
      tokenIn: TOKEN_IN,
      tokenOut: TOKEN_OUT,
      amount: "1000",
    });
    expect(text).toContain("safe_quote is disabled on this server (no Uniswap API key)");
    expect(json.enabled).toBe(false);
    expect(json.reason).toBe("no Uniswap API key");
  });

  test("disabled path never touches the network", async () => {
    clearKey();
    const original = globalThis.fetch;
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      throw new Error("network should not be used");
    }) as unknown as typeof fetch;
    try {
      await safeQuoteTool({ tokenIn: TOKEN_IN, tokenOut: TOKEN_OUT, amount: "1" });
      expect(called).toBe(false);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("reads the key from the environment only and never echoes it", async () => {
    process.env.UNISWAP_API_KEY = KEY;
    const original = globalThis.fetch;
    let seen: { url: string; init: RequestInit } | undefined;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return jsonResponse(quoteBody([ZERO]));
    }) as unknown as typeof fetch;
    try {
      const { text, json } = await safeQuoteTool({
        tokenIn: TOKEN_IN,
        tokenOut: TOKEN_OUT,
        amount: "1000",
        chainId: 11155111,
      });
      expect(seen!.url).toBe("https://trade-api.gateway.uniswap.org/v1/quote");
      expect((seen!.init.headers as Record<string, string>)["x-api-key"]).toBe(KEY);
      const body = JSON.parse(String(seen!.init.body));
      expect(body.amount).toBe("1000");
      expect(body.type).toBe("EXACT_INPUT");
      expect(body.protocols).toEqual(["V4"]);
      expect(json.amountOut).toBe("900");
      expect(json.overall).toBe("clean");
      expect(text).not.toContain(KEY);
      expect(JSON.stringify(json)).not.toContain(KEY);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("a flagged hook on the route blocks it, with a plain advice line", async () => {
    const fetchImpl = (async () => jsonResponse(quoteBody([HOOK], "12345"))) as unknown as typeof fetch;
    const { text, json } = await safeQuoteTool(
      { tokenIn: TOKEN_IN, tokenOut: TOKEN_OUT, amount: "100", chainId: 11155111 },
      { apiKey: KEY, fetchImpl, verdictFor: async () => "flagged" },
    );
    expect(json.amountOut).toBe("12345");
    expect(json.overall).toBe("flagged");
    expect(json.advice).toContain("Do not take this route: hook");
    expect(json.advice).toContain("is flagged");
    expect(text).toContain("Do not take this route");
    const hooks = json.hooks as Array<{ hook: string; verdict: string }>;
    expect(hooks[0].verdict).toBe("flagged");
    expect(hooks[0].hook).toBe(HOOK);
  });

  test("a route with no hook is clean, with the exact advice line", async () => {
    const fetchImpl = (async () => jsonResponse(quoteBody([ZERO]))) as unknown as typeof fetch;
    const { text, json } = await safeQuoteTool(
      { tokenIn: TOKEN_IN, tokenOut: TOKEN_OUT, amount: "100" },
      { apiKey: KEY, fetchImpl, verdictFor: async () => "unknown" },
    );
    expect(json.overall).toBe("clean");
    expect(json.advice).toBe("No hook in this route has a shortfall on record.");
    expect(text).toContain("no-hook pool");
  });

  test("an unknown hook makes the route unverified, not clean", async () => {
    const fetchImpl = (async () => jsonResponse(quoteBody([HOOK]))) as unknown as typeof fetch;
    const { json } = await safeQuoteTool(
      { tokenIn: TOKEN_IN, tokenOut: TOKEN_OUT, amount: "100" },
      { apiKey: KEY, fetchImpl, verdictFor: async () => "unknown" },
    );
    expect(json.overall).toBe("unverified");
    expect(json.advice).toContain("Route not verified");
  });

  test("a Base route uses the committed scan and adds the replay caveat", async () => {
    const fetchImpl = (async () => jsonResponse(quoteBody([BASE_CLEAN]))) as unknown as typeof fetch;
    const { text, json } = await safeQuoteTool(
      { tokenIn: TOKEN_IN, tokenOut: TOKEN_OUT, amount: "100", chainId: 8453 },
      { apiKey: KEY, fetchImpl },
    );
    expect(json.overall).toBe("clean");
    expect(json.advice).toBe("No hook in this route has a shortfall on record.");
    const hooks = json.hooks as Array<{ verdict: string; source: string; poolStatus: string }>;
    expect(hooks[0].verdict).toBe("clean");
    expect(hooks[0].source).toBe("base-replay");
    expect(hooks[0].poolStatus).toBe("clean");
    expect(text).toContain("Information, not proof");
    expect(json.caveat).toContain("Information, not proof");
  });

  test("a Base hook outside the scan is unverified", async () => {
    const unseen = "0x000000000000000000000000000000000000dEaD";
    const fetchImpl = (async () => jsonResponse(quoteBody([unseen]))) as unknown as typeof fetch;
    const { json } = await safeQuoteTool(
      { tokenIn: TOKEN_IN, tokenOut: TOKEN_OUT, amount: "100", chainId: 8453 },
      { apiKey: KEY, fetchImpl },
    );
    expect(json.overall).toBe("unverified");
    const hooks = json.hooks as Array<{ verdict: string; source: string }>;
    expect(hooks[0].verdict).toBe("unknown");
    expect(hooks[0].source).toBe("base-replay");
  });

  test("rejects a bad token, a bad amount and a self-swap before any fetch", async () => {
    await expect(
      safeQuoteTool({ tokenIn: "0x1234", tokenOut: TOKEN_OUT, amount: "1" }, { apiKey: KEY }),
    ).rejects.toThrow(UserInputError);
    await expect(
      safeQuoteTool({ tokenIn: TOKEN_IN, tokenOut: TOKEN_OUT, amount: "1.5" }, { apiKey: KEY }),
    ).rejects.toThrow(/whole number of raw token units/);
    await expect(
      safeQuoteTool({ tokenIn: TOKEN_IN, tokenOut: TOKEN_OUT, amount: "0" }, { apiKey: KEY }),
    ).rejects.toThrow(/greater than 0/);
    await expect(
      safeQuoteTool({ tokenIn: TOKEN_IN, tokenOut: TOKEN_IN, amount: "1" }, { apiKey: KEY }),
    ).rejects.toThrow(/must be different/);
  });

  test("surfaces an API error without the key", async () => {
    const fetchImpl = (async () =>
      jsonResponse({ errorCode: "UNAUTHORIZED" }, 401)) as unknown as typeof fetch;
    let message = "";
    try {
      await safeQuoteTool(
        { tokenIn: TOKEN_IN, tokenOut: TOKEN_OUT, amount: "1" },
        { apiKey: KEY, fetchImpl, verdictFor: async () => "clean" },
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("Trading API 401");
    expect(message).not.toContain(KEY);
  });
});
