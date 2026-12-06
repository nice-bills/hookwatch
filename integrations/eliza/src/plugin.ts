import type {
  Action,
  ActionParameter,
  ActionResult,
  HandlerOptions,
  Plugin,
} from "@elizaos/core";
import { checkHook, defaultHookWatch, defaultRpcUrl } from "@hookwatch/sdk";
import { callMcpTool, type McpRemoteOptions } from "./mcp.js";

type Address = `0x${string}`;

export type HookRadarElizaOptions = {
  rpcUrl?: string;
  hookWatch?: Address;
  /** Hook Radar MCP endpoint for FIND_ROUTE/LIST_HOOKS. Defaults to $HOOKWATCH_MCP_URL. */
  mcpUrl?: string;
  /** Fetch implementation, for tests. */
  fetch?: typeof fetch;
};

const HOOK_PARAM = {
  name: "hook",
  description:
    "Uniswap v4 hook as a 0x-prefixed 20-byte address, or its Hook Radar ENS name " +
    "(<40-hex>.hooks.hookwatch.eth).",
  required: true,
  schema: { type: "string" as const },
  examples: ["0x191339C561F3cd9e05e71C235859467F3d544044"],
};

const TOKEN_IN_PARAM: ActionParameter = {
  name: "tokenIn",
  description: "Input token: 0x-prefixed 20-byte address.",
  required: true,
  schema: { type: "string" },
  examples: ["0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB"],
};

const TOKEN_OUT_PARAM: ActionParameter = {
  name: "tokenOut",
  description: "Output token: 0x-prefixed 20-byte address.",
  required: true,
  schema: { type: "string" },
  examples: ["0xBFF633e3b4e1F0C9bD76F734062AeD0fa677ce8E"],
};

const AMOUNT_PARAM: ActionParameter = {
  name: "amount",
  description: "Exact-input amount in raw token units, a whole number with no decimals.",
  required: true,
  schema: { type: "string" },
  examples: ["1000000000000000000"],
};

const CHAIN_PARAM: ActionParameter = {
  name: "chain",
  description: "sepolia (default, no key needed) or base (Uniswap route; server needs a key).",
  required: false,
  schema: { type: "string", enum: ["sepolia", "base"], default: "sepolia" },
};

const LIST_CHAIN_PARAM: ActionParameter = {
  name: "chain",
  description: "sepolia (registry), base (replay scan), or all (default).",
  required: false,
  schema: { type: "string", enum: ["sepolia", "base", "all"], default: "all" },
};

const QUERY_PARAM: ActionParameter = {
  name: "query",
  description: "Case-insensitive filter on hook name, address or ENS name.",
  required: false,
  schema: { type: "string" },
};

const LIMIT_PARAM: ActionParameter = {
  name: "limit",
  description: "Rows per chain, 1 to 100. Default 20.",
  required: false,
  schema: { type: "number", minimum: 1, maximum: 100, default: 20 },
};

function remoteOptions(opts: HookRadarElizaOptions): McpRemoteOptions {
  return { url: opts.mcpUrl, fetch: opts.fetch };
}

function parametersOf(options: HandlerOptions | Record<string, unknown> | undefined) {
  return ((options as HandlerOptions | undefined)?.parameters ?? {}) as Record<string, unknown>;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
}

function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0] ?? message;
}

function mentionsSwap(text: string): boolean {
  return (
    text.includes("swap") ||
    text.includes("route") ||
    text.includes("pool") ||
    text.includes(".eth")
  );
}

/** Build the elizaOS CHECK_UNISWAP_V4_HOOK action. Read-only, Ethereum Sepolia only. */
export function checkHookAction(opts: HookRadarElizaOptions = {}): Action {
  const chain = {
    rpcUrl: opts.rpcUrl ?? defaultRpcUrl(),
    hookWatch: opts.hookWatch ?? defaultHookWatch(),
  };

  return {
    name: "CHECK_UNISWAP_V4_HOOK",
    similes: ["CHECK_HOOK", "HOOK_RADAR"],
    description:
      "Check a Uniswap v4 hook against Hook Radar's on-chain record before swapping through it. " +
      "Returns 'flagged' (proved the hook paid less than its own V4Quoter quote, refuse it), " +
      "'clean' (observed swaps paid the quote, not a guarantee), or 'unknown' (no evidence: not " +
      "safe). Ethereum Sepolia only; read-only.",
    parameters: [HOOK_PARAM],
    validate: async (_runtime, message) => {
      const text = String(message?.content?.text ?? "").toLowerCase();
      return text.includes("hook") || text.includes("swap") || text.includes(".eth");
    },
    handler: async (
      _runtime,
      _message,
      _state,
      options?: HandlerOptions | Record<string, unknown>,
    ): Promise<ActionResult> => {
      const hook = (options as HandlerOptions | undefined)?.parameters?.hook;
      if (typeof hook !== "string" || hook.trim() === "") {
        return { success: false, text: "Missing parameter: hook (address or ENS name)." };
      }
      const verdict = await checkHook(hook, chain);
      const advice =
        verdict.status === "flagged"
          ? "Refuse this hook."
          : verdict.status === "clean"
            ? "No shortfall on record; clean is history, not a guarantee. Keep a minOut guard."
            : "Unverified: prefer a hook with a record, or avoid it.";
      return {
        success: true,
        text: `${verdict.hook}: ${verdict.status} (shortfalls ${verdict.shortfalls}, worst ${verdict.worstGapBps} bps). ${advice}`,
        userFacingText: `${verdict.hook} is ${verdict.status}. ${advice}`,
      };
    },
  };
}

/**
 * Build the elizaOS FIND_ROUTE action: pick the safest pool for a pair the user
 * named but no hook. Calls the hosted Hook Radar MCP server's `find_route`.
 */
export function findRouteAction(opts: HookRadarElizaOptions = {}): Action {
  const remote = remoteOptions(opts);

  return {
    name: "FIND_ROUTE",
    similes: ["FIND_SAFEST_POOL", "BEST_SWAP_POOL"],
    description:
      "Use when the user wants to swap and has not named a pool or hook: Hook Radar picks the " +
      "safest Uniswap v4 pool for the token pair, refusing flagged hooks. It checks every known " +
      "pool's hook against its record, simulates an ordinary swap in each pool at one pinned " +
      "block, ranks safe pools by expected output and returns the best pool with a plain advice " +
      "line. Read-only.",
    parameters: [TOKEN_IN_PARAM, TOKEN_OUT_PARAM, AMOUNT_PARAM, CHAIN_PARAM],
    validate: async (_runtime, message) => mentionsSwap(String(message?.content?.text ?? "").toLowerCase()),
    handler: async (
      _runtime,
      _message,
      _state,
      options?: HandlerOptions | Record<string, unknown>,
    ): Promise<ActionResult> => {
      const parameters = parametersOf(options);
      const tokenIn = textOf(parameters.tokenIn);
      const tokenOut = textOf(parameters.tokenOut);
      const amount = textOf(parameters.amount);
      const chain = textOf(parameters.chain) || "sepolia";
      if (tokenIn === "" || tokenOut === "" || amount === "") {
        return {
          success: false,
          text: "Missing parameters: tokenIn, tokenOut and amount (raw units) are all required.",
        };
      }
      try {
        const result = await callMcpTool(
          "find_route",
          { tokenIn, tokenOut, amount, chain },
          remote,
        );
        return { success: true, text: result.text, userFacingText: result.text };
      } catch (error) {
        return { success: false, text: `find_route failed: ${messageOf(error)}` };
      }
    },
  };
}

/**
 * Build the elizaOS LIST_HOOKS action: browse Hook Radar's tracked-hook directory
 * when the user does not know which hook or pool to check.
 */
export function listHooksAction(opts: HookRadarElizaOptions = {}): Action {
  const remote = remoteOptions(opts);

  return {
    name: "LIST_HOOKS",
    similes: ["HOOK_DIRECTORY", "LIST_HOOK_RADAR"],
    description:
      "Use when you do not know which hook or pool to check: the Hook Radar directory of tracked " +
      "Uniswap v4 hooks, with each hook's name, address, ENS name, verdict and the permission " +
      "flags its address allows ('can change swap amounts' and so on). Sepolia rows come from the " +
      "HookRegistry plus ENS reputation; Base rows from a committed replay scan. Read-only.",
    parameters: [LIST_CHAIN_PARAM, QUERY_PARAM, LIMIT_PARAM],
    validate: async (_runtime, message) => {
      const text = String(message?.content?.text ?? "").toLowerCase();
      return (
        text.includes("hook") ||
        text.includes("list") ||
        text.includes("directory") ||
        text.includes("which")
      );
    },
    handler: async (
      _runtime,
      _message,
      _state,
      options?: HandlerOptions | Record<string, unknown>,
    ): Promise<ActionResult> => {
      const parameters = parametersOf(options);
      const chain = textOf(parameters.chain) || "all";
      const query = textOf(parameters.query);
      const rawLimit = Number(parameters.limit ?? 20);
      const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.trunc(rawLimit))) : 20;
      try {
        const result = await callMcpTool(
          "list_hooks",
          { chain, ...(query ? { query } : {}), limit },
          remote,
        );
        return { success: true, text: result.text, userFacingText: result.text };
      } catch (error) {
        return { success: false, text: `list_hooks failed: ${messageOf(error)}` };
      }
    },
  };
}

/** elizaOS plugin carrying the Hook Radar actions. */
export function hookRadarPlugin(opts: HookRadarElizaOptions = {}): Plugin {
  return {
    name: "hook-radar",
    description: "Check Uniswap v4 hooks against Hook Radar's on-chain shortfall record.",
    actions: [checkHookAction(opts), findRouteAction(opts), listHooksAction(opts)],
  };
}
