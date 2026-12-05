import { tool, type ToolSet } from "ai";
import { z } from "zod";
import {
  checkHook,
  defaultHookWatch,
  defaultRpcUrl,
  listProofs,
} from "@hookwatch/sdk";

type Address = `0x${string}`;

export type HookRadarToolsOptions = {
  /** Sepolia RPC. Defaults to $HOOKWATCH_RPC_URL / $RPC_URL / the public endpoint. */
  rpcUrl?: string;
  /** Hook Radar router. Defaults to $HOOKWATCH_ADDRESS / the Sepolia deployment. */
  hookWatch?: Address;
};

const hookInput = z
  .string()
  .trim()
  .min(1)
  .describe(
    "Uniswap v4 hook: 0x-prefixed 20-byte address, or its Hook Radar ENS name " +
      "(<40-hex>.hooks.hookwatch.eth).",
  );

/**
 * Hook Radar tools for the Vercel AI SDK.
 *
 * Read-only. The verdict is `clean`, `flagged` or `unknown`; `unknown` is not
 * clean, and `clean` is history, not a guarantee.
 */
export function hookRadarTools(opts: HookRadarToolsOptions = {}): ToolSet {
  const chain = {
    rpcUrl: opts.rpcUrl ?? defaultRpcUrl(),
    hookWatch: opts.hookWatch ?? defaultHookWatch(),
  };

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

/** The two tools, unwrapped, for callers that want a named export. */
export const hookRadarToolSet = hookRadarTools();
