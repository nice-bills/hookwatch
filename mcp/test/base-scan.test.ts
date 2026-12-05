import { describe, expect, test } from "bun:test";
import {
  BASE_CAVEAT,
  BASE_CHAIN_LABEL,
  baseScan,
  lookupBaseHook,
} from "../src/base-scan.js";
import { checkHookTool } from "../src/tools.js";
import type { HookCheck } from "@hookwatch/sdk";

// All offline: the Base scan is a committed data file and the Sepolia read is injected.
const BASE_CLEAN = "0x1270d979f91947a8ec8ab58094f1e3270ff300cc";
const BASE_USER_SHORTFALL = "0x03d2434d5a9ab7fb46bd3c7956a7c62e0cd46044";
const NOT_IN_SCAN = "0x000000000000000000000000000000000000dEaD";

function sepoliaCheck(status: HookCheck["status"], hook: `0x${string}`): HookCheck {
  return {
    hook,
    status,
    cleanTrades: status === "clean" ? 3 : 0,
    shortfalls: status === "flagged" ? 1 : 0,
    worstGapBps: status === "flagged" ? 1799 : 0,
    lastProof: status === "flagged" ? 4 : null,
    source: "onchain",
    ensName: `${hook.slice(2).toLowerCase()}.hooks.hookwatch.eth`,
  };
}

describe("committed Base scan data (offline)", () => {
  test("has the 159-hook table and the scan metadata", () => {
    const { scan, byHook } = baseScan();
    expect(scan.chainId).toBe(8453);
    expect(scan.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(scan.blockRange.from).toBe(66330001);
    expect(scan.blockRange.to).toBe(66405000);
    expect(scan.blockRange.blocks).toBe(75000);
    expect(byHook.size).toBe(159);
  });

  test("each hook entry carries only the four committed fields", () => {
    const { scan } = baseScan();
    for (const entry of scan.hooks) {
      expect(Object.keys(entry).sort()).toEqual(["hook", "poolStatus", "status", "swapsChecked"]);
      expect(["clean", "shortfall", "unknown"]).toContain(entry.poolStatus);
      expect(["clean", "shortfall", "unknown"]).toContain(entry.status);
      expect(Number.isInteger(entry.swapsChecked)).toBe(true);
    }
  });

  test("looks a hook up case-insensitively", () => {
    const upper = BASE_CLEAN.toUpperCase().replace("0X", "0x");
    expect(lookupBaseHook(upper)?.poolStatus).toBe("clean");
    expect(lookupBaseHook(NOT_IN_SCAN)).toBeNull();
  });
});

describe("check_hook on Base (offline)", () => {
  test("answers with the Base chain label, the pool-level verdict and the caveat", async () => {
    const { text, json } = await checkHookTool(BASE_CLEAN, { chain: "base" });
    expect(json.chain).toBe("Base (replay, not on-chain proof)");
    expect(json.chainId).toBe(8453);
    expect(json.verdict).toBe("clean");
    expect(json.poolStatus).toBe("clean");
    expect(json.swapsChecked).toBe(5);
    expect(json.caveat).toBe(BASE_CAVEAT);
    expect(json.links.hook).toContain("basescan.org/address/");
    expect(text).toContain("CLEAN (Base (replay, not on-chain proof))");
    expect(text).toContain("Pool-level record: clean over 5 replayed swap(s)");
    expect(text).toContain("Information, not proof");
  });

  test("keeps user-level context without promoting it to the pool verdict", async () => {
    const { json } = await checkHookTool(BASE_USER_SHORTFALL, { chain: "base" });
    expect(json.poolStatus).toBe("unknown");
    expect(json.verdict).toBe("unknown");
    expect(json.userStatus).toBe("shortfall");
    expect(json.advice).toContain("No evidence either way");
  });

  test("an address outside the scan is unknown, not clean", async () => {
    const { text, json } = await checkHookTool(NOT_IN_SCAN, { chain: "base" });
    expect(json.verdict).toBe("unknown");
    expect(json.swapsChecked).toBe(0);
    expect(text).toContain("not in the Base scan");
  });

  test("auto falls back to Base when Sepolia has no record", async () => {
    const unseen = "0x1270d979f91947a8ec8ab58094f1e3270ff300cc";
    const { json } = await checkHookTool(unseen, {
      chain: "auto",
      deps: { checkSepolia: async (hook) => sepoliaCheck("unknown", hook) },
    });
    expect(json.chain).toBe(BASE_CHAIN_LABEL);
    expect(json.verdict).toBe("clean");
  });

  test("auto keeps a Sepolia verdict when there is one", async () => {
    const flagged = "0x191339C561F3cd9e05e71C235859467F3d544044";
    const { json } = await checkHookTool(flagged, {
      chain: "auto",
      deps: {
        checkSepolia: async (hook) => sepoliaCheck("flagged", hook),
        lookupBase: () => ({ hook: flagged, poolStatus: "clean", status: "clean", swapsChecked: 5 }),
      },
    });
    expect(json.chain).not.toBe(BASE_CHAIN_LABEL);
    expect(json.verdict).toBe("flagged");
  });

  test("an explicit sepolia request never falls back", async () => {
    const { json } = await checkHookTool(BASE_CLEAN, {
      chain: "sepolia",
      deps: { checkSepolia: async (hook) => sepoliaCheck("unknown", hook) },
    });
    expect(json.chain).not.toBe(BASE_CHAIN_LABEL);
    expect(json.verdict).toBe("unknown");
  });
});
