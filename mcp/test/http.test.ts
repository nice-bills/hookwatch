import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startServer, type StartedServer } from "../src/http.js";

const PLANTED = "0x191339C561F3cd9e05e71C235859467F3d544044";

const RPC = "https://ethereum-sepolia-rpc.publicnode.com";

async function isOnline(): Promise<boolean> {
  try {
    const res = await fetch(RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const online = await isOnline();

describe("HTTP transport", () => {
  let started: StartedServer;
  let client: Client;

  beforeAll(async () => {
    started = startServer(0, "127.0.0.1");
    client = new Client({ name: "hookwatch-mcp-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${started.url}/mcp`)));
  }, 30_000);

  afterAll(async () => {
    await client?.close().catch(() => {});
    started?.server.stop(true);
  });

  test("GET /health returns ok", async () => {
    const res = await fetch(`${started.url}/health`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  test("tools/list exposes the four tools with schemas", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("check_hook");
    expect(names).toContain("get_proof");
    expect(names).toContain("recent_proofs");
    expect(names).toContain("list_hooks");
    expect(names).toContain("about");
    for (const tool of tools) {
      expect(tool.description?.length ?? 0).toBeGreaterThan(40);
    }
    const check = tools.find((t) => t.name === "check_hook")!;
    expect(check.inputSchema.required).toContain("hook");
  });

  test("tools/list includes safe_quote and check_hook's chain parameter", async () => {
    const { tools } = await client.listTools();
    const safeQuote = tools.find((t) => t.name === "safe_quote");
    expect(safeQuote).toBeDefined();
    expect(safeQuote!.inputSchema.required).toEqual(
      expect.arrayContaining(["tokenIn", "tokenOut", "amount"]),
    );
    const check = tools.find((t) => t.name === "check_hook")!;
    const chain = (check.inputSchema.properties as Record<string, { enum?: string[] }>).chain;
    expect(chain.enum).toEqual(["auto", "sepolia", "base"]);
  });

  test("check_hook answers from the committed Base scan over HTTP", async () => {
    const result = (await client.callTool({
      name: "check_hook",
      arguments: { hook: "0x1270d979f91947a8ec8ab58094f1e3270ff300cc", chain: "base" },
    })) as {
      isError?: boolean;
      content: Array<{ text?: string }>;
      structuredContent?: Record<string, unknown>;
    };
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.chain).toBe("Base (replay, not on-chain proof)");
    expect(result.structuredContent?.verdict).toBe("clean");
    expect(result.content[0]?.text).toContain("Information, not proof");
  });

  test("prompts/list exposes before_swap", async () => {
    const { prompts } = await client.listPrompts();
    const prompt = prompts.find((p) => p.name === "before_swap");
    expect(prompt).toBeDefined();
    const { messages } = await client.getPrompt({ name: "before_swap" });
    const body = JSON.stringify(messages);
    expect(body).toContain("check_hook");
    expect(body).toContain("flagged");
  });

  test("about works over HTTP with no arguments", async () => {
    const result = (await client.callTool({ name: "about", arguments: {} })) as {
      content: Array<{ type: string; text?: string }>;
      structuredContent?: Record<string, unknown>;
    };
    expect(result.content[0]?.text).toContain("Hook Radar");
    expect(result.structuredContent?.chain).toContain("Sepolia");
  });

  test("check_hook returns a friendly error for a bad address", async () => {
    const result = (await client.callTool({
      name: "check_hook",
      arguments: { hook: "0x1234" },
    })) as { isError?: boolean; content: Array<{ text?: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("40 hex characters");
  });

  test.skipIf(!online)(
    "check_hook on the planted hook over HTTP",
    async () => {
      const result = (await client.callTool({
        name: "check_hook",
        arguments: { hook: PLANTED },
      })) as {
        isError?: boolean;
        content: Array<{ text?: string }>;
        structuredContent?: Record<string, unknown>;
      };
      expect(result.isError).toBeFalsy();
      const json = result.structuredContent as { verdict: string; latestProof: { gapBps: number } };
      expect(json.verdict).toBe("flagged");
      expect(json.latestProof.gapBps).toBeGreaterThan(1000);
      expect(result.content[0]?.text).toContain("FLAGGED");
      // The structured JSON is also visible to plain text-only clients.
      expect(result.content[1]?.text).toContain('"verdict": "flagged"');
    },
    60_000,
  );
});
