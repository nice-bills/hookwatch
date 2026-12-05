import type { Action, ActionResult, HandlerOptions, Plugin } from "@elizaos/core";
import { checkHook, defaultHookWatch, defaultRpcUrl } from "@hookwatch/sdk";

type Address = `0x${string}`;

export type HookRadarElizaOptions = {
  rpcUrl?: string;
  hookWatch?: Address;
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

/** elizaOS plugin carrying the Hook Radar action. */
export function hookRadarPlugin(opts: HookRadarElizaOptions = {}): Plugin {
  return {
    name: "hook-radar",
    description: "Check Uniswap v4 hooks against Hook Radar's on-chain shortfall record.",
    actions: [checkHookAction(opts)],
  };
}
