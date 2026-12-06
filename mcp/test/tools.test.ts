import { describe, expect, test } from "bun:test";
import type { Address } from "viem";
import type { HookCheck } from "@hookwatch/sdk";
import {
  UserInputError,
  aboutTool,
  checkHookTool,
  getProofTool,
  recentProofsTool,
  resolveHookInput,
} from "../src/tools.js";

// Live Sepolia fixtures (docs/live-sepolia.md).
const PLANTED = "0x191339C561F3cd9e05e71C235859467F3d544044";
const HONEST = "0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044";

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
if (!online) console.warn("[test] Sepolia RPC unreachable: live integration tests skipped.");

describe("input validation (offline)", () => {
  test("accepts an address and derives the ENS name", () => {
    const { address, ensName } = resolveHookInput(PLANTED);
    expect(address).toBe(PLANTED);
    expect(ensName).toBe("191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth");
  });

  test("accepts a Hook Radar ENS name", () => {
    const { address } = resolveHookInput(
      "191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth",
    );
    expect(address).toBe(PLANTED);
  });

  test("rejects a short address with a friendly message", () => {
    expect(() => resolveHookInput("0x1234")).toThrow(UserInputError);
    expect(() => resolveHookInput("0x1234")).toThrow(/40 hex characters/);
  });

  test("rejects a non-hook ENS name", () => {
    expect(() => resolveHookInput("vitalik.eth")).toThrow(/not a Hook Radar hook name/);
  });

  test("rejects junk", () => {
    expect(() => resolveHookInput("hello")).toThrow(/neither an address nor an ENS name/);
  });

  test("rejects an out-of-range proof id without touching the RPC", async () => {
    await expect(getProofTool(-1)).rejects.toThrow(/whole number/);
  });

  test("rejects a limit above 20", async () => {
    await expect(recentProofsTool(21)).rejects.toThrow(/1 to 20/);
  });

  test("about() explains the verdict and the limits", () => {
    const { text, json } = aboutTool();
    expect(text).toContain("flagged");
    expect(text).toContain("Sepolia");
    expect(json.tools).toContain("check_hook");
  });

  test("about() mentions the live check in safe_quote", () => {
    const { text, json } = aboutTool();
    expect(text).toContain("simulates the same swap");
    expect((json.safeQuote as { liveCheck?: string }).liveCheck).toContain("V4Quoter");
  });

  test("about() mentions list_hooks and the safety tiers", () => {
    const { text, json } = aboutTool();
    expect(text).toContain("list_hooks");
    expect(json.tools).toContain("list_hooks");
    expect((json.listHooks as { tool?: string }).tool).toBe("list_hooks");
    expect((json.findRoute as { does?: string }).does).toContain("safety tiers");
  });

  test("about() uses the live registry default, not the stale env-var to-do", () => {
    const { text, json } = aboutTool();
    const findRoute = json.findRoute as { poolList: string };
    const listHooks = json.listHooks as { noRegistry: string };
    expect(findRoute.poolList).toContain("every poolsOf(hook) in the HookRegistry");
    expect(findRoute.poolList).not.toContain("when HOOK_REGISTRY_ADDRESS is set");
    expect(listHooks.noRegistry).not.toContain("Until HOOK_REGISTRY_ADDRESS is set");
    expect(listHooks.noRegistry).toContain("default live Sepolia address");
    expect(text).not.toContain("Until HOOK_REGISTRY_ADDRESS is set");
  });

  test("about() says a hook with no record is live-clean, never clean", () => {
    const { text, json } = aboutTool();
    const findRoute = json.findRoute as { does: string };
    expect(findRoute.does).toContain("live-clean, never clean");
    expect((json.safeQuote as { liveCheck: string }).liveCheck).toContain("live-clean");
    expect(text).toContain("reported as live-clean");
  });
});

describe("check_hook Sepolia reputation (offline)", () => {
  test("shows the five ENS records as reputation and a one-line summary", async () => {
    const { text, json } = await checkHookTool(HONEST, {
      chain: "sepolia",
      deps: {
        checkSepolia: async (hook) => ({
          hook,
          status: "clean",
          cleanTrades: 4,
          shortfalls: 1,
          worstGapBps: 1800,
          lastProof: 2,
          source: "ens",
          ensName: `${hook.slice(2).toLowerCase()}.hooks.hookwatch.eth`,
        }),
        readReputation: async () => ({
          status: "clean",
          cleanTrades: 4,
          shortfalls: 1,
          worstGapBps: 1800,
          lastProof: 2,
        }),
      },
    });
    expect(json.reputation).toEqual({
      status: "clean",
      cleanTrades: 4,
      shortfalls: 1,
      worstGapBps: 1800,
      lastProof: 2,
    });
    expect(text).toContain("ENS record: 4 clean trades, 1 shortfall, worst gap 1800 bps");
  });

  test("a failed ENS reputation read leaves the field null and the verdict intact", async () => {
    const { text, json } = await checkHookTool(HONEST, {
      chain: "sepolia",
      deps: {
        checkSepolia: async (hook) => unknownCheck(hook),
        readReputation: async () => {
          throw new Error("ens rpc down");
        },
      },
    });
    expect(json.reputation).toBeNull();
    expect(json.verdict).toBe("unknown");
    expect(text).not.toContain("ENS record:");
  });
});

// Permission bits: 0x…0008 has beforeSwapReturnsDelta set; 0x…0100 has neither delta bit.
const CAN_CHANGE = "0x0000000000000000000000000000000000000008";
const CANNOT_CHANGE = "0x0000000000000000000000000000000000000100";

const unknownCheck = (hook: Address): HookCheck => ({
  hook,
  status: "unknown",
  cleanTrades: 0,
  shortfalls: 0,
  worstGapBps: 0,
  lastProof: null,
  source: "onchain",
  ensName: `${hook.slice(2).toLowerCase()}.hooks.hookwatch.eth`,
});

describe("check_hook unknown answers add the permission-bit line (offline)", () => {
  test("Sepolia: a hook with no delta bits cannot take a cut directly, but beforeSwap can change the fee", async () => {
    const { text, json } = await checkHookTool(CANNOT_CHANGE, {
      chain: "sepolia",
      deps: { checkSepolia: async (hook) => unknownCheck(hook) },
    });
    expect(json.verdict).toBe("unknown");
    expect(json.canChangeSwapAmounts).toBe(false);
    expect(text).toContain("do not let it return deltas (it cannot take a cut directly)");
    expect(text).toContain("beforeSwap hook can still change the fee or move the price");
    expect(text).not.toContain("run safe_quote");
  });

  test("Sepolia: a hook with a delta bit can take a cut directly, points to safe_quote", async () => {
    const { text, json } = await checkHookTool(CAN_CHANGE, {
      chain: "sepolia",
      deps: { checkSepolia: async (hook) => unknownCheck(hook) },
    });
    expect(json.verdict).toBe("unknown");
    expect(json.canChangeSwapAmounts).toBe(true);
    expect(text).toContain("let it return deltas, so it can take a cut directly");
    expect(text).toContain("run safe_quote on a route through it for a live check");
  });

  test("Base: an unscanned hook gets the same permission-bit line", async () => {
    const { text, json } = await checkHookTool(CAN_CHANGE, {
      chain: "base",
      deps: { lookupBase: () => null },
    });
    expect(json.verdict).toBe("unknown");
    expect(json.canChangeSwapAmounts).toBe(true);
    expect(text).toContain("run safe_quote on a route through it for a live check");
  });

  test("Base: no delta bits means it cannot take a cut directly", async () => {
    const { text, json } = await checkHookTool(CANNOT_CHANGE, {
      chain: "base",
      deps: { lookupBase: () => null },
    });
    expect(json.verdict).toBe("unknown");
    expect(json.canChangeSwapAmounts).toBe(false);
    expect(text).toContain("it cannot take a cut directly");
  });
});

describe.skipIf(!online)("live Sepolia (integration)", () => {
  test("check_hook flags the planted quote-dodging hook, with a proof", async () => {
    const { text, json } = await checkHookTool(PLANTED);
    expect(json.verdict).toBe("flagged");
    expect(json.shortfalls).toBeGreaterThan(0);
    expect(json.advice).toMatch(/Do not swap/i);
    expect(json.latestProof).not.toBeNull();
    expect(json.latestProof!.gapBps).toBeGreaterThan(1000); // ~18%
    expect(text).toContain("FLAGGED");
  }, 60_000);

  test("check_hook passes the honest hook and refuses to overclaim", async () => {
    const { text, json } = await checkHookTool(HONEST);
    expect(json.verdict).toBe("clean");
    expect(json.shortfalls).toBe(0);
    expect(json.cleanTrades).toBeGreaterThan(0);
    expect(text).toContain("not a guarantee");
  }, 60_000);

  test("check_hook works from the ENS name", async () => {
    const { json } = await checkHookTool(
      "191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth",
    );
    expect(json.verdict).toBe("flagged");
  }, 60_000);

  test("check_hook says unknown for an unseen hook", async () => {
    // A random address Hook Radar has never seen.
    const { json } = await checkHookTool("0x000000000000000000000000000000000000dEaD");
    expect(json.verdict).toBe("unknown");
    expect(json.advice).toContain("No evidence either way");
  }, 60_000);

  test("get_proof decodes a real proof with links", async () => {
    const { text, json } = await getProofTool(0);
    expect(json.gapBps).toBeGreaterThan(0);
    expect(json.hook).toBe(PLANTED);
    expect(json.blockUrl).toContain("sepolia.etherscan.io/block/");
    expect(text).toContain("ShortfallProof #0");
  }, 60_000);

  test("recent_proofs returns newest first and respects limit", async () => {
    const { json } = await recentProofsTool(3);
    const proofs = json.proofs as Array<{ id: number }>;
    expect(proofs.length).toBeLessThanOrEqual(3);
    expect(proofs.length).toBeGreaterThan(0);
    const ids = proofs.map((p) => p.id);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
  }, 60_000);
});
