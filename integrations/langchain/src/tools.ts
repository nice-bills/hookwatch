import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { checkHook, defaultHookWatch, defaultRpcUrl } from "@hookwatch/sdk";
import { callMcpTool } from "./mcp.js";

type Address = `0x${string}`;

export type HookRadarLangChainOptions = {
  rpcUrl?: string;
  hookWatch?: Address;
  /** Hook Radar MCP endpoint for findRoute/listHooks. Defaults to $HOOKWATCH_MCP_URL. */
  mcpUrl?: string;
  /** Fetch implementation, for tests. */
  fetch?: typeof fetch;
};

export const checkHookSchema = z.object({
  hook: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Uniswap v4 hook: 0x-prefixed 20-byte address, or its Hook Radar ENS name " +
        "(<40-hex>.hooks.hookwatch.eth).",
    ),
});

export const findRouteSchema = z.object({
  tokenIn: z.string().trim().min(1).describe("Input token: 0x-prefixed 20-byte address."),
  tokenOut: z.string().trim().min(1).describe("Output token: 0x-prefixed 20-byte address."),
  amount: z
    .union([z.string(), z.number()])
    .describe("Exact-input amount in raw token units (whole number, no decimals)."),
  chain: z
    .enum(["sepolia", "base"])
    .default("sepolia")
    .describe("sepolia (default): Hook Radar's known pools, no key needed. base: Uniswap route."),
});

export const listHooksSchema = z.object({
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
});

/**
 * LangChain JS tool: check one Uniswap v4 hook before a swap.
 *
 * Read-only, Ethereum Sepolia only. `unknown` is not clean; `clean` is observed
 * history, not a guarantee.
 */
export function hookRadarTool(opts: HookRadarLangChainOptions = {}) {
  const chain = {
    rpcUrl: opts.rpcUrl ?? defaultRpcUrl(),
    hookWatch: opts.hookWatch ?? defaultHookWatch(),
  };

  return tool(
    async ({ hook }) => checkHook(hook, chain),
    {
      name: "checkHook",
      description:
        "Check one Uniswap v4 hook against Hook Radar's on-chain record before swapping through it. " +
        "Returns status 'flagged' (proved the hook paid less than its own V4Quoter quote), 'clean', " +
        "or 'unknown' (no evidence: not safe). Refuse flagged hooks. Ethereum Sepolia only.",
      schema: checkHookSchema,
    },
  );
}

/**
 * LangChain JS tool: pick the safest pool for a token pair.
 *
 * Calls the hosted Hook Radar MCP server (`find_route`), which reads the pool
 * list, checks every hook's record, simulates each pool and ranks the safe ones.
 */
export function findRouteTool(opts: HookRadarLangChainOptions = {}) {
  const remote = { url: opts.mcpUrl, fetch: opts.fetch };

  return tool(
    async ({ tokenIn, tokenOut, amount, chain = "sepolia" }) => {
      const result = await callMcpTool(
        "find_route",
        { tokenIn, tokenOut, amount: String(amount), chain },
        remote,
      );
      return { summary: result.text, ...result.json };
    },
    {
      name: "findRoute",
      description:
        "Use when the user wants to swap and has not named a pool or hook: Hook Radar picks the " +
        "safest Uniswap v4 pool for the token pair, refusing flagged hooks. It checks every known " +
        "pool's hook against its record, simulates an ordinary swap in each pool at one pinned " +
        "block, ranks safe pools by expected output and returns the best pool with a plain advice " +
        "line. chain 'sepolia' (default, no key) or 'base' (Uniswap route, server needs a key).",
      schema: findRouteSchema,
    },
  );
}

/**
 * LangChain JS tool: browse Hook Radar's directory of tracked v4 hooks.
 *
 * Calls the hosted Hook Radar MCP server (`list_hooks`) when the agent does not
 * know which hook or pool to check.
 */
export function listHooksTool(opts: HookRadarLangChainOptions = {}) {
  const remote = { url: opts.mcpUrl, fetch: opts.fetch };

  return tool(
    async ({ chain = "all", query, limit = 20 }) => {
      const result = await callMcpTool(
        "list_hooks",
        { chain, ...(query ? { query } : {}), limit },
        remote,
      );
      return { summary: result.text, ...result.json };
    },
    {
      name: "listHooks",
      description:
        "Use when you do not know which hook or pool to check: the Hook Radar directory of " +
        "tracked Uniswap v4 hooks, with each hook's name, address, ENS name, verdict and the " +
        "permission flags its address allows ('can change swap amounts' and so on). Sepolia rows " +
        "come from the HookRegistry plus ENS reputation; Base rows from a committed replay scan. " +
        "Read-only.",
      schema: listHooksSchema,
    },
  );
}

/** All three Hook Radar tools, for a LangChain agent tool list. */
export function hookRadarTools(opts: HookRadarLangChainOptions = {}) {
  return [hookRadarTool(opts), findRouteTool(opts), listHooksTool(opts)];
}

/** Ready-made tool with defaults from the environment. */
export const checkHookTool = hookRadarTool();
