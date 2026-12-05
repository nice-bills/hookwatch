import { ActionProvider, type Action, type Network } from "@coinbase/agentkit";
import { z } from "zod";
import {
  SEPOLIA_CHAIN_ID,
  checkHook,
  defaultHookWatch,
  defaultRpcUrl,
  type HookCheck,
} from "@hookwatch/sdk";

type Address = `0x${string}`;

export type HookRadarAgentKitOptions = {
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

export const guardSwapRouteSchema = z.object({
  hooks: z
    .array(z.string().trim().min(1))
    .min(1)
    .describe("Every distinct hook address on the swap route (the `hooks` field of each v4 pool key)."),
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

/**
 * Read-only Hook Radar actions for Coinbase AgentKit.
 *
 * `check_uniswap_v4_hook` returns one verdict. `guard_swap_route` checks every
 * hook on a route and refuses unless all are `clean`; `unknown` is not clean.
 * Ethereum Sepolia only, no wallet, no writes.
 */
export class HookRadarActionProvider extends ActionProvider {
  private readonly chain: { rpcUrl: string; hookWatch: Address };

  constructor(opts: HookRadarAgentKitOptions = {}) {
    super("hook_radar", []);
    this.chain = {
      rpcUrl: opts.rpcUrl ?? defaultRpcUrl(),
      hookWatch: opts.hookWatch ?? defaultHookWatch(),
    };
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
    ];
  }
}

/** Factory, matching the built-in AgentKit provider style. */
export const hookRadarActionProvider = (opts: HookRadarAgentKitOptions = {}) =>
  new HookRadarActionProvider(opts);
