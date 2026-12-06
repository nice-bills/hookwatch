import { describe, expect, test } from "bun:test";
import { DEFAULT_MCP_URL } from "../src/mcp.js";
import { checkHookTool, findRouteTool, hookRadarTools, listHooksTool } from "../src/tools.js";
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

type FindRouteOutput = { summary: string; chain: string; best: { label: string } };
type ListHooksOutput = { summary: string; hooks: Array<{ hook: string; verdict: string }> };

describe("langchain findRoute / listHooks against a mocked MCP server", () => {
  test("findRoute invokes find_route with raw-unit amount and default chain", async () => {
    const { impl, calls } = mockMcp(
      mcpResult({
        chain: "sepolia",
        chainId: 11155111,
        best: { label: "no hook" },
        advice: "Swap through the no hook pool.",
      }),
    );
    const result = (await findRouteTool({ mcpUrl: "https://hookradar.test/mcp", fetch: impl }).invoke({
      tokenIn: HWETH,
      tokenOut: HWUSD,
      amount: "1000000000000000000",
    })) as unknown as FindRouteOutput;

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
    expect(result.best.label).toBe("no hook");
    expect(result.summary).toBe("Hook Radar answered.");
  });

  test("findRoute defaults to the hosted endpoint", async () => {
    const { impl, calls } = mockMcp(mcpResult({ chain: "base", best: null }));
    await findRouteTool({ fetch: impl }).invoke({
      tokenIn: HWETH,
      tokenOut: HWUSD,
      amount: 7,
      chain: "base",
    });
    expect(calls[0].url).toBe(DEFAULT_MCP_URL);
    expect((calls[0].rpc.params as { arguments: Record<string, unknown> }).arguments).toEqual({
      tokenIn: HWETH,
      tokenOut: HWUSD,
      amount: "7",
      chain: "base",
    });
  });

  test("listHooks invokes list_hooks with chain, query and limit", async () => {
    const { impl, calls } = mockMcp(
      mcpResult({
        chain: "sepolia",
        query: "honest",
        hooks: [{ chain: "sepolia", hook: HONEST, name: "honest hook", verdict: "clean" }],
      }),
    );
    const result = (await listHooksTool({
      mcpUrl: "https://hookradar.test/mcp",
      fetch: impl,
    }).invoke({ chain: "sepolia", query: "honest", limit: 5 })) as unknown as ListHooksOutput;

    expect((calls[0].rpc.params as { name: string }).name).toBe("list_hooks");
    expect((calls[0].rpc.params as { arguments: object }).arguments).toEqual({
      chain: "sepolia",
      query: "honest",
      limit: 5,
    });
    expect(result.hooks[0].verdict).toBe("clean");
  });

  test("a tool error becomes a one-line throw", async () => {
    const { impl } = mockMcp({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: "Error: no known Sepolia pool trades that pair." }],
        isError: true,
      },
    });
    await expect(
      findRouteTool({ mcpUrl: "https://hookradar.test/mcp", fetch: impl }).invoke({
        tokenIn: HWETH,
        tokenOut: HWUSD,
        amount: "1",
      }),
    ).rejects.toThrow("no known Sepolia pool trades that pair");
  });

  test("an SSE-framed reply is parsed", async () => {
    const frame =
      "event: message\n" +
      `data: ${JSON.stringify(mcpResult({ chain: "sepolia", best: { label: "no hook" } }))}\n\n`;
    const { impl } = mockMcp(frame, { headers: { "content-type": "text/event-stream" } });
    const result = (await findRouteTool({
      mcpUrl: "https://hookradar.test/mcp",
      fetch: impl,
    }).invoke({ tokenIn: HWETH, tokenOut: HWUSD, amount: "1" })) as unknown as {
      best: { label: string };
    };
    expect(result.best.label).toBe("no hook");
  });

  test("hookRadarTools returns checkHook, findRoute and listHooks", () => {
    expect(hookRadarTools().map((t) => t.name)).toEqual(["checkHook", "findRoute", "listHooks"]);
  });
});

const online = await sepoliaOnline();

describe("langchain checkHook tool against live Sepolia", () => {
  test.skipIf(!online)("flags the planted hook", async () => {
    const verdict = (await checkHookTool.invoke({ hook: PLANTED })) as { status: string };
    expect(verdict.status).toBe("flagged");
  }, 30_000);

  test.skipIf(!online)("clears the honest hook", async () => {
    const verdict = (await checkHookTool.invoke({ hook: HONEST })) as { status: string };
    expect(verdict.status).toBe("clean");
  }, 30_000);
});
