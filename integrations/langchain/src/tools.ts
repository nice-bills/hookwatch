import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { checkHook, defaultHookWatch, defaultRpcUrl } from "@hookwatch/sdk";

type Address = `0x${string}`;

export type HookRadarLangChainOptions = {
  rpcUrl?: string;
  hookWatch?: Address;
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

/** Ready-made tool with defaults from the environment. */
export const checkHookTool = hookRadarTool();
