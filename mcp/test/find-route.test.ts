import { describe, expect, test } from "bun:test";
import type { Address } from "viem";
import type { HookStatus } from "@hookwatch/sdk";
import type { LiveVerdict, ProbeStepResult, V4Leg } from "../src/probe.js";
import { UserInputError } from "../src/tools.js";
import { findRouteTool, parsePools, type RoutePool } from "../src/find-route.js";

// Offline: the ENS pool read, the recorded verdict and the live probe are injected.
const HWETH = "0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB" as Address;
const HWUSD = "0xBFF633e3b4e1F0C9bD76F734062AeD0fa677ce8E" as Address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const HONEST = "0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044" as Address;
const PLANTED = "0x191339C561F3cd9e05e71C235859467F3d544044" as Address;
const UNRELATED_TOKEN = "0x00000000000000000000000000000000000000aa" as Address;

const POOLS: RoutePool[] = [
  { label: "no hook", currency0: HWETH, currency1: HWUSD, fee: 3000, tickSpacing: 60, hooks: ZERO },
  {
    label: "disclosed 0.30% fee hook",
    currency0: HWETH,
    currency1: HWUSD,
    fee: 3000,
    tickSpacing: 60,
    hooks: HONEST,
  },
  {
    label: "planted quote-dodging hook",
    currency0: HWETH,
    currency1: HWUSD,
    fee: 3000,
    tickSpacing: 60,
    hooks: PLANTED,
  },
];

type Recorded = { status: HookStatus; ensName: string };

/** Recorded verdicts: the planted hook is flagged, everything else is clean. */
function recordedVerdicts(overrides: Record<string, HookStatus> = {}) {
  return async (hook: Address): Promise<Recorded> => {
    const status = overrides[hook.toLowerCase()] ?? (hook.toLowerCase() === PLANTED.toLowerCase() ? "flagged" : "clean");
    return { status, ensName: `${hook.slice(2).toLowerCase()}.hooks.hookwatch.eth` };
  };
}

type Output = {
  sim: string;
  verdict: LiveVerdict;
  quoted?: string;
  gapBps?: number;
  reason?: string;
};

const DEFAULT_OUTPUTS: Record<string, Output> = {
  [ZERO.toLowerCase()]: { sim: "997000", verdict: "clean" },
  [HONEST.toLowerCase()]: {
    sim: "993020",
    quoted: "993020",
    gapBps: 0,
    verdict: "clean",
  },
  [PLANTED.toLowerCase()]: {
    sim: "820000",
    quoted: "1000000",
    gapBps: 1800,
    verdict: "flagged",
    reason: "a normal swap was paid 1800 bps less than the quote",
  },
};

function fakeProbe(outputs: Record<string, Output> = DEFAULT_OUTPUTS) {
  const seen: { leg: V4Leg; block?: bigint }[] = [];
  const probe = async (
    _chainId: number,
    leg: V4Leg,
    amountIn: bigint,
    block?: bigint,
  ): Promise<ProbeStepResult> => {
    seen.push({ leg, block });
    const out = outputs[leg.hooks.toLowerCase()];
    if (!out) throw new Error(`no fixture for ${leg.hooks}`);
    return {
      block: block?.toString() ?? "100",
      amountIn: amountIn.toString(),
      simulated: out.sim,
      ...(out.quoted !== undefined ? { quoted: out.quoted } : {}),
      ...(out.gapBps !== undefined ? { gapBps: out.gapBps } : {}),
      verdict: out.verdict,
      reason: out.reason ?? "a normal swap was paid what the quote promised",
    };
  };
  return { probe, seen };
}

const swap = { tokenIn: HWETH, tokenOut: HWUSD, amount: "1000000" };

describe("find_route on Sepolia (offline)", () => {
  test("ranks the unflagged pools by simulated output and skips the flagged one", async () => {
    const { probe, seen } = fakeProbe();
    const { text, json } = await findRouteTool(swap, {
      readPools: async () => POOLS,
      checkHook: recordedVerdicts(),
      probe,
    });

    expect(json.poolsSource).toBe("ens");
    expect(json.chain).toBe("sepolia");
    const best = json.best as { label: string; ensName: string | null; expectedOut: string; verdict: string };
    expect(best.label).toBe("no hook");
    expect(best.ensName).toBeNull();
    expect(best.expectedOut).toBe("997000");
    expect(best.verdict).toBe("clean");

    const candidates = json.candidates as Array<{ label: string; verdict: string }>;
    expect(candidates).toHaveLength(3);
    expect(candidates.find((c) => c.label === "planted quote-dodging hook")!.verdict).toBe("flagged");
    expect(candidates.find((c) => c.label === "disclosed 0.30% fee hook")!.verdict).toBe("clean");

    // All candidates were measured, and pinned to the same block after the first.
    expect(seen).toHaveLength(3);
    expect(seen.map((s) => s.leg.tokenIn)).toEqual([HWETH, HWETH, HWETH]);
    expect(seen.slice(1).every((s) => s.block === 100n)).toBe(true);

    expect(text).toContain("Best pool: no hook (no hook), expected out 997000.");
    expect(text).toContain(
      "Skipped: planted quote-dodging hook — flagged (a normal swap was paid 1800 bps less than the quote).",
    );
    expect(text).toContain("Advice: ");
    expect(text).toContain("not the on-chain ShortfallProof");
  });

  test("a record mismatch still decides: either source flag drops the pool", async () => {
    // Recorded flagged, live clean.
    const cleanLive = { ...DEFAULT_OUTPUTS, [PLANTED.toLowerCase()]: { sim: "999000", verdict: "clean" as LiveVerdict } };
    const first = fakeProbe(cleanLive);
    const a = await findRouteTool(swap, {
      readPools: async () => POOLS,
      checkHook: recordedVerdicts(),
      probe: first.probe,
    });
    const aBest = a.json.best as { label: string };
    expect(aBest.label).toBe("no hook");
    expect(
      (a.json.candidates as Array<{ label: string; verdict: string }>).find((c) => c.label === "planted quote-dodging hook")!
        .verdict,
    ).toBe("flagged");

    // No record (unknown), live flagged: the live check drops it too.
    const second = fakeProbe();
    const b = await findRouteTool(swap, {
      readPools: async () => POOLS,
      checkHook: recordedVerdicts({ [PLANTED.toLowerCase()]: "unknown" }),
      probe: second.probe,
    });
    const bBest = b.json.best as { label: string };
    expect(bBest.label).toBe("no hook");
    const planted = (b.json.candidates as Array<{ label: string; verdict: string; recorded: string }>).find(
      (c) => c.label === "planted quote-dodging hook",
    )!;
    expect(planted.recorded).toBe("unknown");
    expect(planted.verdict).toBe("flagged");
    expect(b.text).toContain("planted quote-dodging hook — flagged");
  });

  test("falls back to the bundled pool list when the ENS read fails or is missing", async () => {
    const { probe } = fakeProbe();
    const deps = { checkHook: recordedVerdicts(), probe };

    const thrown = await findRouteTool(swap, {
      ...deps,
      readPools: async () => {
        throw new Error("ens rpc down");
      },
    });
    expect(thrown.json.poolsSource).toBe("bundled");
    expect((thrown.json.best as { label: string }).label).toBe("no hook");
    expect((thrown.json.candidates as unknown[]).length).toBe(3);

    const empty = await findRouteTool(swap, { ...deps, readPools: async () => null });
    expect(empty.json.poolsSource).toBe("bundled");
    expect(empty.text).toContain("bundled Sepolia copy");
  });

  test("matches the pair in either order and ignores pools for other tokens", async () => {
    const { probe, seen } = fakeProbe();
    const extra: RoutePool = {
      label: "unrelated pool",
      currency0: HWETH,
      currency1: UNRELATED_TOKEN,
      fee: 500,
      tickSpacing: 10,
      hooks: ZERO,
    };
    const { json } = await findRouteTool(
      { tokenIn: HWUSD, tokenOut: HWETH, amount: "1000000" },
      { readPools: async () => [...POOLS, extra], checkHook: recordedVerdicts(), probe },
    );
    expect((json.candidates as unknown[]).length).toBe(3);
    expect(seen.every((s) => s.leg.tokenIn === HWUSD && s.leg.tokenOut === HWETH)).toBe(true);
    expect((json.best as { expectedOut: string }).expectedOut).toBe("997000");
  });

  test("says so when every known pool is flagged", async () => {
    const outputs: Record<string, Output> = {
      [ZERO.toLowerCase()]: { sim: "997000", verdict: "flagged", reason: "live flag" },
      [HONEST.toLowerCase()]: { sim: "993020", verdict: "flagged", reason: "live flag" },
      [PLANTED.toLowerCase()]: { sim: "820000", verdict: "flagged", reason: "live flag" },
    };
    const { probe } = fakeProbe(outputs);
    const { text, json } = await findRouteTool(swap, {
      readPools: async () => POOLS,
      checkHook: recordedVerdicts(),
      probe,
    });
    expect(json.best).toBeNull();
    expect(json.advice).toBe("Do not swap: every known pool for this pair is flagged.");
    expect(text).toContain("Best pool: none");
  });

  test("a probe that throws leaves the pool unverified instead of crashing", async () => {
    const probe = async () => {
      throw new Error("rpc down");
    };
    const { json } = await findRouteTool(swap, {
      readPools: async () => POOLS,
      checkHook: recordedVerdicts({ [PLANTED.toLowerCase()]: "unknown" }),
      probe,
    });
    // No simulated output anywhere, so nothing can be ranked.
    expect(json.best).toBeNull();
    const candidates = json.candidates as Array<{
      label: string;
      verdict: string;
      live: { verdict: string; reason: string };
    }>;
    expect(candidates.every((c) => c.live.reason === "rpc down")).toBe(true);
    const planted = candidates.find((c) => c.label === "planted quote-dodging hook")!;
    expect(planted.verdict).toBe("unknown");
    expect(candidates.find((c) => c.label === "no hook")!.verdict).toBe("clean");
  });

  test("rejects bad tokens, amounts, a self-swap, a bad chain and an unknown pair", async () => {
    const deps = { readPools: async () => POOLS, checkHook: recordedVerdicts(), probe: fakeProbe().probe };
    await expect(findRouteTool({ ...swap, tokenIn: "0x1234" }, deps)).rejects.toThrow(UserInputError);
    await expect(findRouteTool({ ...swap, amount: "1.5" }, deps)).rejects.toThrow(
      /whole number of raw token units/,
    );
    await expect(findRouteTool({ ...swap, amount: "0" }, deps)).rejects.toThrow(/greater than 0/);
    await expect(findRouteTool({ ...swap, tokenOut: HWETH }, deps)).rejects.toThrow(/must be different/);
    await expect(
      findRouteTool({ ...swap, chain: "mainnet" as unknown as "sepolia" }, deps),
    ).rejects.toThrow(/sepolia.*base/);
    await expect(
      findRouteTool({ ...swap, tokenOut: UNRELATED_TOKEN }, deps),
    ).rejects.toThrow(/No known Sepolia pool/);
  });
});

describe("hookwatch.pools parsing", () => {
  test("accepts a valid JSON array and drops unusable entries", () => {
    const pools = parsePools(
      JSON.stringify([
        {
          label: "no hook",
          currency0: HWETH,
          currency1: HWUSD,
          fee: 3000,
          tickSpacing: 60,
          hooks: ZERO,
        },
        { label: "broken", currency0: "0x1234", currency1: HWUSD, fee: 3000, tickSpacing: 60, hooks: ZERO },
      ]),
    );
    expect(pools).toHaveLength(1);
    expect(pools![0].label).toBe("no hook");
  });

  test("returns null for missing or malformed records", () => {
    expect(parsePools("not json")).toBeNull();
    expect(parsePools("{}")).toBeNull();
    expect(parsePools("[]")).toBeNull();
  });
});
