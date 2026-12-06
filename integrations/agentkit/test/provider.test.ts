import { describe, expect, test } from "bun:test";
import { DEFAULT_MCP_URL } from "../src/mcp.js";
import { hookRadarActionProvider } from "../src/provider.js";
import { sepoliaOnline } from "./live.js";

const PLANTED = "0x191339c561f3cd9e05e71c235859467f3d544044";
const HONEST = "0xfe0f9f28128bfcbb1f4e3da46a68faa510490044";
const HWETH = "0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB";
const HWUSD = "0xBFF633e3b4e1F0C9bD76F734062AeD0fa677ce8E";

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

type Invoke = (args: Record<string, unknown>) => Promise<string>;
const invoke = (name: string, opts: Parameters<typeof hookRadarActionProvider>[0] = {}) => {
  const found = hookRadarActionProvider(opts)
    .getActions()
    .find((a) => a.name === name);
  if (!found) throw new Error(`missing action ${name}`);
  return found.invoke as unknown as Invoke;
};

describe("agentkit find_route / list_hooks against a mocked MCP server", () => {
  test("find_route posts the pair, raw-unit amount and default chain", async () => {
    const { impl, calls } = mockMcp(
      mcpResult({
        chain: "sepolia",
        chainId: 11155111,
        best: { label: "no hook" },
        advice: "Swap through the no hook pool.",
      }),
    );
    const result = JSON.parse(
      await invoke("find_route", { mcpUrl: "https://hookradar.test/mcp", fetch: impl })({
        tokenIn: HWETH,
        tokenOut: HWUSD,
        amount: "1000000000000000000",
      }),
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
    expect(result.best.label).toBe("no hook");
    expect(result.summary).toBe("Hook Radar answered.");
  });

  test("find_route defaults to the hosted endpoint", async () => {
    const { impl, calls } = mockMcp(mcpResult({ chain: "base", best: null }));
    await invoke("find_route", { fetch: impl })({
      tokenIn: HWETH,
      tokenOut: HWUSD,
      amount: 9,
      chain: "base",
    });
    expect(calls[0].url).toBe(DEFAULT_MCP_URL);
    expect((calls[0].rpc.params as { arguments: object }).arguments).toEqual({
      tokenIn: HWETH,
      tokenOut: HWUSD,
      amount: "9",
      chain: "base",
    });
  });

  test("list_hooks posts chain, query and limit", async () => {
    const { impl, calls } = mockMcp(
      mcpResult({
        chain: "sepolia",
        query: "honest",
        hooks: [{ chain: "sepolia", hook: HONEST, name: "honest hook", verdict: "clean" }],
      }),
    );
    const result = JSON.parse(
      await invoke("list_hooks", { mcpUrl: "https://hookradar.test/mcp", fetch: impl })({
        chain: "sepolia",
        query: "honest",
        limit: 5,
      }),
    );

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
      invoke("find_route", { mcpUrl: "https://hookradar.test/mcp", fetch: impl })({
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
    const result = JSON.parse(
      await invoke("find_route", { mcpUrl: "https://hookradar.test/mcp", fetch: impl })({
        tokenIn: HWETH,
        tokenOut: HWUSD,
        amount: "1",
      }),
    );
    expect(result.best.label).toBe("no hook");
  });
});

describe("agentkit ActionProvider", () => {
  const provider = hookRadarActionProvider();
  const actions = provider.getActions();
  const action = (name: string) => {
    const found = actions.find((a) => a.name === name);
    if (!found) throw new Error(`missing action ${name}`);
    return found;
  };

  test("exposes the four documented action names", () => {
    expect(actions.map((a) => a.name)).toEqual([
      "check_uniswap_v4_hook",
      "guard_swap_route",
      "find_route",
      "list_hooks",
    ]);
  });

  test("only supports Sepolia", () => {
    expect(provider.supportsNetwork({ protocolFamily: "evm", chainId: "11155111" })).toBe(true);
    expect(provider.supportsNetwork({ protocolFamily: "evm", chainId: "8453" })).toBe(false);
  });

  test.skipIf(!online)("check_uniswap_v4_hook flags the planted hook", async () => {
    const verdict = JSON.parse(await action("check_uniswap_v4_hook").invoke({ hook: PLANTED }));
    expect(verdict.status).toBe("flagged");
  }, 30_000);

  test.skipIf(!online)("check_uniswap_v4_hook clears the honest hook", async () => {
    const verdict = JSON.parse(await action("check_uniswap_v4_hook").invoke({ hook: HONEST }));
    expect(verdict.status).toBe("clean");
  }, 30_000);

  test.skipIf(!online)("guard_swap_route refuses a route with the planted hook", async () => {
    const guard = JSON.parse(await action("guard_swap_route").invoke({ hooks: [HONEST, PLANTED] }));
    expect(guard.ok).toBe(false);
    expect(guard.decision).toBe("refuse");
  }, 30_000);

  test.skipIf(!online)("guard_swap_route okays an all-clean route", async () => {
    const guard = JSON.parse(await action("guard_swap_route").invoke({ hooks: [HONEST] }));
    expect(guard.ok).toBe(true);
    expect(guard.decision).toBe("ok");
  }, 30_000);
});
