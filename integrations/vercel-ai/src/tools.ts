import { tool, type ToolSet } from "ai";
import { z } from "zod";
import {
  checkHook,
  defaultHookWatch,
  defaultRpcUrl,
  listProofs,
} from "@hookwatch/sdk";
import { callMcpTool } from "./mcp.js";

type Address = `0x${string}`;

export type HookRadarToolsOptions = {
  /** Sepolia RPC. Defaults to $HOOKWATCH_RPC_URL / $RPC_URL / the public endpoint. */
  rpcUrl?: string;
  /** Hook Radar router. Defaults to $HOOKWATCH_ADDRESS / the Sepolia deployment. */
  hookWatch?: Address;
  /** Hook Radar MCP endpoint for findRoute/listHooks. Defaults to $HOOKWATCH_MCP_URL. */
  mcpUrl?: string;
  /** Fetch implementation, for tests. */
  fetch?: typeof fetch;
};

const hookInput = z
  .string()
  .trim()
  .min(1)
  .describe(
    "Uniswap v4 hook: 0x-prefixed 20-byte address, or its Hook Radar ENS name " +
      "(<40-hex>.hooks.hookwatch.eth).",
  );

const tokenInput = (which: "input" | "output") =>
  z
    .string()
    .trim()
    .min(1)
    .describe(`${which === "input" ? "Input" : "Output"} token: 0x-prefixed 20-byte address.`);

const amountInput = z
  .union([z.string(), z.number()])
  .describe("Exact-input amount in raw token units (whole number, no decimals).");

const chainInput = z
  .enum(["sepolia", "base"])
  .default("sepolia")
  .describe("sepolia (default): Hook Radar's known pools, no key needed. base: Uniswap route.");

/**
 * Hook Radar tools for the Vercel AI SDK.
 *
 * Read-only. The verdict is `clean`, `flagged` or `unknown`; `unknown` is not
 * clean, and `clean` is history, not a guarantee. `findRoute` and `listHooks`
 * call the hosted Hook Radar MCP server, so they need no chain reader.
 */
export function hookRadarTools(opts: HookRadarToolsOptions = {}): ToolSet {
  const chain = {
    rpcUrl: opts.rpcUrl ?? defaultRpcUrl(),
    hookWatch: opts.hookWatch ?? defaultHookWatch(),
  };
  const remote = { url: opts.mcpUrl, fetch: opts.fetch };

  return {
    checkHook: tool({
      description:
        "Check one Uniswap v4 hook against Hook Radar's on-chain record before swapping through " +
        "it. Returns status 'flagged' (proved the hook paid less than its own V4Quoter quote), " +
        "'clean', or 'unknown' (no evidence: not safe). Refuse flagged hooks; say that clean is " +
        "observed history, not a guarantee. Ethereum Sepolia only.",
      inputSchema: z.object({ hook: hookInput }),
      execute: async ({ hook }) => checkHook(hook, chain),
    }),

    findRoute: tool({
      description:
        "Use when the user wants to swap and has not named a pool or hook: Hook Radar picks the " +
        "safest Uniswap v4 pool for the token pair, refusing flagged hooks. It checks every known " +
        "pool's hook against its record, simulates an ordinary swap in each pool at one pinned " +
        "block, ranks safe pools by expected output and returns the best pool with a plain advice " +
        "line. chain 'sepolia' (default, no key) or 'base' (Uniswap route, server needs a key).",
      inputSchema: z.object({
        tokenIn: tokenInput("input"),
        tokenOut: tokenInput("output"),
        amount: amountInput,
        chain: chainInput,
      }),
      execute: async ({ tokenIn, tokenOut, amount, chain = "sepolia" }) => {
        const result = await callMcpTool(
          "find_route",
          { tokenIn, tokenOut, amount: String(amount), chain },
          remote,
        );
        return { summary: result.text, ...result.json };
      },
    }),

    listHooks: tool({
      description:
        "Use when you do not know which hook or pool to check: the Hook Radar directory of " +
        "tracked Uniswap v4 hooks, with each hook's name, address, ENS name, verdict and the " +
        "permission flags its address allows ('can change swap amounts' and so on). Sepolia rows " +
        "come from the HookRegistry plus ENS reputation; Base rows from a committed replay scan. " +
        "Read-only.",
      inputSchema: z.object({
        chain: z
          .enum(["sepolia", "base", "all"])
          .default("all")
          .describe("sepolia (registry), base (replay scan), or all (default)."),
        query: z
          .string()
          .trim()
          .optional()
          .describe("Case-insensitive filter on name, hook address or ENS name."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe("Rows per chain, 1 to 100. Default 20."),
      }),
      execute: async ({ chain = "all", query, limit = 20 }) => {
        const result = await callMcpTool(
          "list_hooks",
          { chain, ...(query ? { query } : {}), limit },
          remote,
        );
        return { summary: result.text, ...result.json };
      },
    }),

    recentProofs: tool({
      description:
        "List the newest shortfall proofs Hook Radar recorded on Ethereum Sepolia, newest first. " +
        "Each proof shows the hook, the quote, what it actually settled, and the gap in bps.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(20).default(5).describe("How many proofs, 1 to 20."),
      }),
      execute: async ({ limit }) => {
        const proofs = await listProofs(chain);
        return proofs
          .slice(-limit)
          .reverse()
          .map((p) => ({
            proofId: p.proofId,
            hook: p.hook,
            quoted: p.quoted.toString(),
            settled: p.settled.toString(),
            gapBps: p.gapBps,
            blockNumber: p.blockNumber,
          }));
      },
    }),
  };
}

/** The tools, unwrapped, for callers that want a named export. */
export const hookRadarToolSet = hookRadarTools();
