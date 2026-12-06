import { describe, expect, test } from "bun:test";
import { DEFAULT_MCP_URL } from "../src/mcp.js";
import { hookRadarTools } from "../src/tools.js";
import { sepoliaOnline } from "./live.js";

const PLANTED = "0x191339c561f3cd9e05e71c235859467f3d544044";
const HONEST = "0xfe0f9f28128bfcbb1f4e3da46a68faa510490044";
const HWETH = "0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB";
const HWUSD = "0xBFF633e3b4e1F0C9bD76F734062AeD0fa677ce8E";

type Executable = { execute: (input: never, options: never) => Promise<unknown> };
const run = (t: unknown, input: object) =>
  (t as Executable).execute(input as never, { toolCallId: "test", messages: [] } as never);

const online = await sepoliaOnline();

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

describe("vercel-ai findRoute / listHooks against a mocked MCP server", () => {
  test("findRoute posts find_route with raw-unit amount and default chain", async () => {
    const { impl, calls } = mockMcp(
      mcpResult({
        chain: "sepolia",
        chainId: 11155111,
        best: { label: "no hook", hooks: "0x0000000000000000000000000000000000000000" },
        advice: "Swap through the no hook pool.",
      }),
    );
    const tools = hookRadarTools({ mcpUrl: "https://hookradar.test/mcp", fetch: impl });
    const result = (await run(tools.findRoute, {
      tokenIn: HWETH,
      tokenOut: HWUSD,
      amount: "1000000000000000000",
    })) as { summary: string; chain: string; best: { label: string } };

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
    expect(result.chain).toBe("sepolia");
    expect(result.best.label).toBe("no hook");
    expect(result.summary).toBe("Hook Radar answered.");
  });

  test("findRoute defaults to the hosted endpoint", async () => {
    const { impl, calls } = mockMcp(mcpResult({ chain: "sepolia", best: null }));
    const tools = hookRadarTools({ fetch: impl });
    await run(tools.findRoute, { tokenIn: HWETH, tokenOut: HWUSD, amount: "1", chain: "base" });
    expect(calls[0].url).toBe(DEFAULT_MCP_URL);
    expect((calls[0].rpc.params as { arguments: { chain: string } }).arguments.chain).toBe("base");
  });

  test("listHooks posts list_hooks with chain, query and limit", async () => {
    const { impl, calls } = mockMcp(
      mcpResult({
        chain: "sepolia",
        query: "honest",
        hooks: [{ chain: "sepolia", hook: HONEST, name: "honest hook", verdict: "clean" }],
      }),
    );
    const tools = hookRadarTools({ mcpUrl: "https://hookradar.test/mcp", fetch: impl });
    const result = (await run(tools.listHooks, {
      chain: "sepolia",
      query: "honest",
      limit: 5,
    })) as { hooks: Array<{ hook: string; verdict: string }>; summary: string };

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
    const tools = hookRadarTools({ mcpUrl: "https://hookradar.test/mcp", fetch: impl });
    await expect(
      run(tools.findRoute, { tokenIn: HWETH, tokenOut: HWUSD, amount: "1" }),
    ).rejects.toThrow("no known Sepolia pool trades that pair");
  });

  test("the summary keeps the server's JSON block out of the text", async () => {
    const { impl } = mockMcp({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [
          { type: "text", text: "Best pool: no hook." },
          { type: "text", text: '```json\n{"best":{"label":"no hook"}}\n```' },
        ],
        structuredContent: { best: { label: "no hook" } },
      },
    });
    const tools = hookRadarTools({ mcpUrl: "https://hookradar.test/mcp", fetch: impl });
    const result = (await run(tools.findRoute, {
      tokenIn: HWETH,
      tokenOut: HWUSD,
      amount: "1",
    })) as { summary: string };
    expect(result.summary).toBe("Best pool: no hook.");
  });

  test("an SSE-framed reply is parsed", async () => {
    const frame =
      "event: message\n" +
      `data: ${JSON.stringify(mcpResult({ chain: "sepolia", best: { label: "no hook" } }))}\n\n`;
    const { impl } = mockMcp(frame, { headers: { "content-type": "text/event-stream" } });
    const tools = hookRadarTools({ mcpUrl: "https://hookradar.test/mcp", fetch: impl });
    const result = (await run(tools.findRoute, {
      tokenIn: HWETH,
      tokenOut: HWUSD,
      amount: "1",
    })) as { best: { label: string } };
    expect(result.best.label).toBe("no hook");
  });
});

describe("vercel-ai tools against live Sepolia", () => {
  test.skipIf(!online)("checkHook flags the planted hook", async () => {
    const tools = hookRadarTools();
    const verdict = (await run(tools.checkHook, { hook: PLANTED })) as { status: string };
    expect(verdict.status).toBe("flagged");
  }, 30_000);

  test.skipIf(!online)("checkHook clears the honest hook", async () => {
    const tools = hookRadarTools();
    const verdict = (await run(tools.checkHook, { hook: HONEST })) as { status: string };
    expect(verdict.status).toBe("clean");
  }, 30_000);

  test.skipIf(!online)("recentProofs returns the planted hook", async () => {
    const tools = hookRadarTools();
    const proofs = (await run(tools.recentProofs, { limit: 20 })) as { hook: string }[];
    expect(proofs.some((p) => p.hook.toLowerCase() === PLANTED)).toBe(true);
  }, 30_000);
});
