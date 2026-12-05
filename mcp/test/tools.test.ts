import { describe, expect, test } from "bun:test";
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
