import { ActionProvider, type Action, type Network } from "@coinbase/agentkit";
import { z } from "zod";
import {
  SEPOLIA_CHAIN_ID,
  checkHook,
  defaultHookWatch,
  defaultRpcUrl,
  type HookCheck,
} from "@hookwatch/sdk";
import { callMcpTool } from "./mcp.js";

type Address = `0x${string}`;

export type HookRadarAgentKitOptions = {
  rpcUrl?: string;
  hookWatch?: Address;
  /** Hook Radar MCP endpoint for find_route/list_hooks. Defaults to $HOOKWATCH_MCP_URL. */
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

export const guardSwapRouteSchema = z.object({
  hooks: z
    .array(z.string().trim().min(1))
    .min(1)
    .describe("Every distinct hook address on the swap route (the `hooks` field of each v4 pool key)."),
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

type Verdict = Pick<HookCheck, "hook" | "status" | "cleanTrades" | "shortfalls" | "worstGapBps" | "lastProof">;

function summarize(check: HookCheck): Verdict {
  return {
    hook: check.hook,
    status: check.status,
    cleanTrades: check.cleanTrades,
    shortfalls: check.shortfalls,
    worstGapBps: check.worstGapBps,
    lastProof: check.lastProof,
  };
}

const ZERO = "0x0000000000000000000000000000000000000000";

const FIND_ROUTE_DESCRIPTION =
  "Use when the user wants to swap and has not named a pool or hook: Hook Radar picks the safest " +
  "Uniswap v4 pool for the token pair, refusing flagged hooks. It checks every known pool's hook " +
  "against its record, simulates an ordinary swap in each pool at one pinned block, ranks safe " +
  "pools by expected output and returns the best pool with a plain advice line. chain 'sepolia' " +
  "(default, no key) or 'base' (Uniswap route, server needs a key). Read-only."

const LIST_HOOKS_DESCRIPTION =
  "Use when you do not know which hook or pool to check: the Hook Radar directory of tracked " +
  "Uniswap v4 hooks, with each hook's name, address, ENS name, verdict and the permission flags " +
  "its address allows ('can change swap amounts' and so on). Sepolia rows come from the " +
  "HookRegistry plus ENS reputation; Base rows from a committed replay scan. Read-only."

/**
 * Read-only Hook Radar actions for Coinbase AgentKit.
 *
 * `check_uniswap_v4_hook` returns one verdict and `guard_swap_route` checks every
 * hook on a route; both use the on-chain record on Sepolia (`unknown` is not
 * clean). `find_route` and `list_hooks` call the hosted Hook Radar MCP server, so
 * they work when the user has not named a hook yet. No wallet, no writes.
 */
export class HookRadarActionProvider extends ActionProvider {
  private readonly chain: { rpcUrl: string; hookWatch: Address };
  private readonly remote: { url?: string; fetch?: typeof fetch };

  constructor(opts: HookRadarAgentKitOptions = {}) {
    super("hook_radar", []);
    this.chain = {
      rpcUrl: opts.rpcUrl ?? defaultRpcUrl(),
      hookWatch: opts.hookWatch ?? defaultHookWatch(),
    };
    this.remote = { url: opts.mcpUrl, fetch: opts.fetch };
  }

  supportsNetwork(network: Network): boolean {
    return network.chainId === String(SEPOLIA_CHAIN_ID);
  }

  getActions(): Action[] {
    return [
      {
        name: "check_uniswap_v4_hook",
        description:
          "Check one Uniswap v4 hook against Hook Radar's on-chain record: 'flagged' means the hook " +
          "was proved to settle a swap for less than its own V4Quoter quote; 'clean' means every " +
          "guarded swap observed paid the quote; 'unknown' means no evidence, which is not safe. " +
          "Call before swapping through a hook. Ethereum Sepolia only.",
        schema: checkHookSchema,
        invoke: async (args: z.infer<typeof checkHookSchema>): Promise<string> =>
          JSON.stringify(summarize(await checkHook(args.hook, this.chain)), null, 2),
      },
      {
        name: "guard_swap_route",
        description:
          "Check every Uniswap v4 hook on a swap route and return a go/no-go. Refuses the route if " +
          "any hook is 'flagged' or 'unknown'; only an all-clean route returns ok. The zero address " +
          "(no hook) is skipped. Ethereum Sepolia only; read-only.",
        schema: guardSwapRouteSchema,
        invoke: async (args: z.infer<typeof guardSwapRouteSchema>): Promise<string> => {
          const hooks = [...new Set(args.hooks.map((h) => h.trim()))].filter(
            (h) => h.toLowerCase() !== ZERO,
          );
          const checks = await Promise.all(hooks.map((hook) => checkHook(hook, this.chain)));
          const blocking = checks.filter((c) => c.status !== "clean");
          return JSON.stringify(
            {
              ok: blocking.length === 0,
              decision: blocking.length === 0 ? "ok" : "refuse",
              reason:
                blocking.length === 0
                  ? "Every hook on the route is clean on Hook Radar's record."
                  : `Refusing route: ${blocking
                      .map((c) => `${c.hook} is ${c.status}`)
                      .join("; ")}. unknown is unverified, not safe.`,
              hooks: checks.map(summarize),
            },
            null,
            2,
          );
        },
      },
      {
        name: "find_route",
        description: FIND_ROUTE_DESCRIPTION,
        schema: findRouteSchema,
        invoke: async (args: z.infer<typeof findRouteSchema>): Promise<string> => {
          const result = await callMcpTool(
            "find_route",
            {
              tokenIn: args.tokenIn,
              tokenOut: args.tokenOut,
              amount: String(args.amount),
              chain: args.chain ?? "sepolia",
            },
            this.remote,
          );
          return JSON.stringify({ summary: result.text, ...result.json }, null, 2);
        },
      },
      {
        name: "list_hooks",
        description: LIST_HOOKS_DESCRIPTION,
        schema: listHooksSchema,
        invoke: async (args: z.infer<typeof listHooksSchema>): Promise<string> => {
          const query = args.query?.trim();
          const result = await callMcpTool(
            "list_hooks",
            {
              chain: args.chain ?? "all",
              ...(query ? { query } : {}),
              limit: args.limit ?? 20,
            },
            this.remote,
          );
          return JSON.stringify({ summary: result.text, ...result.json }, null, 2);
        },
      },
    ];
  }
}

/** Factory, matching the built-in AgentKit provider style. */
export const hookRadarActionProvider = (opts: HookRadarAgentKitOptions = {}) =>
  new HookRadarActionProvider(opts);
