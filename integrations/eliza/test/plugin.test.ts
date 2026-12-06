import { describe, expect, test } from "bun:test";
import type { ActionResult, HandlerOptions } from "@elizaos/core";
import { DEFAULT_MCP_URL } from "../src/mcp.js";
import { hookRadarPlugin } from "../src/plugin.js";
import { sepoliaOnline } from "./live.js";

const PLANTED = "0x191339c561f3cd9e05e71c235859467f3d544044";
const HONEST = "0xfe0f9f28128bfcbb1f4e3da46a68faa510490044";
const HWETH = "0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB";
const HWUSD = "0xBFF633e3b4e1F0C9bD76F734062AeD0fa677ce8E";

/** A fetch that records each JSON-RPC request and replies with one canned body. */
function mockMcp(body: unknown, init: ResponseInit = {}) {
  const calls: Array<{ url: string; rpc: Record<string, unknown> }> = [];
  const impl = (async (url: string | URL | Request, requestInit?: RequestInit) => {
    calls.push({
      url: String(url),
      rpc: JSON.parse(String(requestInit?.body)) as Record<string, unknown>,
    });
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    return new Response(payload, {
      ...init,
      headers: { "content-type": "application/json", ...(init.headers as object) },
    });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

function mcpResult(structuredContent: object, text = "Hook Radar answered.") {
  return {
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text }], structuredContent },
  };
}

type Options = Parameters<typeof hookRadarPlugin>[0];

function call(name: string, opts: Options, parameters: Record<string, unknown>) {
  const plugin = hookRadarPlugin(opts);
  const found = plugin.actions?.find((a) => a.name === name);
  if (!found) throw new Error(`missing action ${name}`);
  return found.handler(
    {} as never,
    { content: { text: "swap some tokens" } } as never,
    undefined,
    { parameters } as HandlerOptions,
  ) as Promise<ActionResult>;
}

describe("elizaOS FIND_ROUTE / LIST_HOOKS against a mocked MCP server", () => {
  test("FIND_ROUTE posts the pair, raw-unit amount and default chain", async () => {
    const { impl, calls } = mockMcp(
      mcpResult({
        chain: "sepolia",
        chainId: 11155111,
        best: { label: "no hook" },
        advice: "Swap through the no hook pool.",
      }),
    );
    const result = await call(
      "FIND_ROUTE",
      { mcpUrl: "https://hookradar.test/mcp", fetch: impl },
      { tokenIn: HWETH, tokenOut: HWUSD, amount: "1000000000000000000" },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://hookradar.test/mcp");
    expect(calls[0].rpc.method).toBe("tools/call");
    expect(calls[0].rpc.params).toEqual({
      name: "find_route",
      arguments: {
        tokenIn: HWETH,
        tokenOut: HWUSD,
        amount: "1000000000000000000",
        chain: "sepolia",
      },
    });
    expect(result.success).toBe(true);
    expect(result.text).toBe("Hook Radar answered.");
  });

  test("FIND_ROUTE defaults to the hosted endpoint", async () => {
    const { impl, calls } = mockMcp(mcpResult({ chain: "base", best: null }));
    await call(
      "FIND_ROUTE",
      { fetch: impl },
      { tokenIn: HWETH, tokenOut: HWUSD, amount: 5, chain: "base" },
    );
    expect(calls[0].url).toBe(DEFAULT_MCP_URL);
    expect((calls[0].rpc.params as { arguments: object }).arguments).toEqual({
      tokenIn: HWETH,
      tokenOut: HWUSD,
      amount: "5",
      chain: "base",
    });
  });

  test("FIND_ROUTE refuses to call without tokenIn, tokenOut and amount", async () => {
    const { impl, calls } = mockMcp(mcpResult({}));
    const result = await call(
      "FIND_ROUTE",
      { mcpUrl: "https://hookradar.test/mcp", fetch: impl },
      { tokenIn: HWETH },
    );
    expect(result.success).toBe(false);
    expect(result.text).toContain("tokenOut");
    expect(calls).toHaveLength(0);
  });

  test("LIST_HOOKS posts chain, query and limit", async () => {
    const { impl, calls } = mockMcp(
      mcpResult({
        chain: "sepolia",
        query: "honest",
        hooks: [{ chain: "sepolia", hook: HONEST, name: "honest hook", verdict: "clean" }],
      }),
    );
    const result = await call(
      "LIST_HOOKS",
      { mcpUrl: "https://hookradar.test/mcp", fetch: impl },
      { chain: "sepolia", query: "honest", limit: 5 },
    );

    expect((calls[0].rpc.params as { name: string }).name).toBe("list_hooks");
    expect((calls[0].rpc.params as { arguments: object }).arguments).toEqual({
      chain: "sepolia",
      query: "honest",
      limit: 5,
    });
    expect(result.success).toBe(true);
  });

  test("a tool error comes back as a failed action, not a throw", async () => {
    const { impl } = mockMcp({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: "Error: no known Sepolia pool trades that pair." }],
        isError: true,
      },
    });
    const result = await call(
      "FIND_ROUTE",
      { mcpUrl: "https://hookradar.test/mcp", fetch: impl },
      { tokenIn: HWETH, tokenOut: HWUSD, amount: "1" },
    );
    expect(result.success).toBe(false);
    expect(result.text).toContain("no known Sepolia pool trades that pair");
  });

  test("an SSE-framed reply is parsed", async () => {
    const frame =
      "event: message\n" +
      `data: ${JSON.stringify(mcpResult({ chain: "sepolia", best: { label: "no hook" } }))}\n\n`;
    const { impl } = mockMcp(frame, { headers: { "content-type": "text/event-stream" } });
    const result = await call(
      "FIND_ROUTE",
      { mcpUrl: "https://hookradar.test/mcp", fetch: impl },
      { tokenIn: HWETH, tokenOut: HWUSD, amount: "1" },
    );
    expect(result.success).toBe(true);
  });
});

const online = await sepoliaOnline();
const plugin = hookRadarPlugin();
const check = plugin.actions![0];

const run = async (hook: string) =>
  check.handler({} as never, { content: { text: "check this hook" } } as never, undefined, {
    parameters: { hook },
  } as HandlerOptions);

describe("elizaOS plugin", () => {
  test("registers the three Hook Radar actions", () => {
    const names = plugin.actions?.map((a) => a.name);
    expect(names).toEqual(["CHECK_UNISWAP_V4_HOOK", "FIND_ROUTE", "LIST_HOOKS"]);
  });

  test.skipIf(!online)("flags the planted hook", async () => {
    const result = await run(PLANTED);
    expect(result.success).toBe(true);
    expect(result.text).toContain("flagged");
  }, 30_000);

  test.skipIf(!online)("clears the honest hook", async () => {
    const result = await run(HONEST);
    expect(result.success).toBe(true);
    expect(result.text).toContain("clean");
  }, 30_000);
});
