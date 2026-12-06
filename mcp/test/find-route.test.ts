import { describe, expect, test } from "bun:test";
import type { Address } from "viem";
import type { HookStatus } from "@hookwatch/sdk";
import type { LiveVerdict, ProbeStepResult, V4Leg } from "../src/probe.js";
import type { HookReputation } from "../src/reputation.js";
import { ZERO_ADDRESS, type RegistrySnapshot } from "../src/registry.js";
import { UserInputError } from "../src/tools.js";
import { findRouteTool, parsePools, type FindRouteDeps, type RoutePool } from "../src/find-route.js";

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

// The HookRegistry is not deployed in these tests; find_route must stay offline.
const EMPTY_REGISTRY: RegistrySnapshot = {
  address: ZERO_ADDRESS,
  deployed: false,
  entries: [],
  pools: new Map(),
};
const emptyRegistry = async () => EMPTY_REGISTRY;

const NEW_HOOK = "0x0000000000000000000000000000000000000064" as Address;

const CLEAN_RECORD: HookReputation = {
  status: "clean",
  cleanTrades: 3,
  shortfalls: 0,
  worstGapBps: 0,
  lastProof: null,
};
const NO_RECORD: HookReputation = {
  status: "unknown",
  cleanTrades: 0,
  shortfalls: 0,
  worstGapBps: 0,
  lastProof: null,
};

function reputationFor(map: Record<string, HookReputation>) {
  return async (hook: Address): Promise<HookReputation | null> => map[hook.toLowerCase()] ?? null;
}

describe("find_route on Sepolia (offline)", () => {
  test("ranks the unflagged pools by simulated output and skips the flagged one", async () => {
    const { probe, seen } = fakeProbe();
    const { text, json } = await findRouteTool(swap, {
      readPools: async () => POOLS,
      checkHook: recordedVerdicts(),
      registry: emptyRegistry,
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

    expect(text).toContain("Best pool: no hook, expected out 997000.");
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
      registry: emptyRegistry,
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
      registry: emptyRegistry,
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
    const deps = { checkHook: recordedVerdicts(), registry: emptyRegistry, probe };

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
      { readPools: async () => [...POOLS, extra], checkHook: recordedVerdicts(), registry: emptyRegistry, probe },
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
      registry: emptyRegistry,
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
      registry: emptyRegistry,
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
    const deps = {
      readPools: async () => POOLS,
      checkHook: recordedVerdicts(),
      registry: emptyRegistry,
      probe: fakeProbe().probe,
    };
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

  test("prefers a recorded-clean pool over a no-record pool that pays more", async () => {
    const pools: RoutePool[] = [
      { label: "honest hook", currency0: HWETH, currency1: HWUSD, fee: 3000, tickSpacing: 60, hooks: HONEST },
      { label: "new hook", currency0: HWETH, currency1: HWUSD, fee: 3000, tickSpacing: 60, hooks: NEW_HOOK },
    ];
    const outputs: Record<string, Output> = {
      [HONEST.toLowerCase()]: { sim: "900000", quoted: "900000", gapBps: 0, verdict: "clean" },
      [NEW_HOOK.toLowerCase()]: { sim: "999000", quoted: "999000", gapBps: 0, verdict: "clean" },
    };
    const { json } = await findRouteTool(swap, {
      readPools: async () => pools,
      checkHook: recordedVerdicts({ [NEW_HOOK.toLowerCase()]: "unknown" }),
      reputation: reputationFor({
        [HONEST.toLowerCase()]: CLEAN_RECORD,
        [NEW_HOOK.toLowerCase()]: NO_RECORD,
      }),
      registry: emptyRegistry,
      probe: fakeProbe(outputs).probe,
    });
    const best = json.best as { label: string; tier: string; expectedOut: string; reputation: { cleanTrades: number } };
    expect(best.label).toBe("honest hook");
    expect(best.tier).toBe("recorded");
    expect(best.expectedOut).toBe("900000");
    expect(best.reputation.cleanTrades).toBe(3);
    const candidates = json.candidates as Array<{ label: string; tier: string | null; reputation: unknown }>;
    expect(candidates.find((c) => c.label === "new hook")!.tier).toBe("live-only");
    expect(candidates.find((c) => c.label === "new hook")!.reputation).toMatchObject({ cleanTrades: 0 });
  });

  test("uses a live-only pool only when no recorded tier exists, and says so", async () => {
    const pools: RoutePool[] = [
      { label: "new hook", currency0: HWETH, currency1: HWUSD, fee: 3000, tickSpacing: 60, hooks: NEW_HOOK },
    ];
    const { text, json } = await findRouteTool(swap, {
      readPools: async () => pools,
      checkHook: recordedVerdicts({ [NEW_HOOK.toLowerCase()]: "unknown" }),
      reputation: reputationFor({ [NEW_HOOK.toLowerCase()]: NO_RECORD }),
      registry: emptyRegistry,
      probe: fakeProbe({
        [NEW_HOOK.toLowerCase()]: { sim: "999000", quoted: "999000", gapBps: 0, verdict: "clean" },
      }).probe,
    });
    const best = json.best as { label: string; tier: string; expectedOut: string; verdict: string };
    expect(best.label).toBe("new hook");
    expect(best.tier).toBe("live-only");
    expect(best.verdict).toBe("live-clean");
    expect(text).toContain("no Hook Radar record yet; passed one live check only");
    expect(String(json.advice)).toContain("no Hook Radar record yet; passed one live check only");
    const candidate = (json.candidates as Array<{ label: string; verdict: string }>)[0];
    expect(candidate.verdict).toBe("live-clean");
  });

  test("never ranks a flagged pool, even when it pays the most", async () => {
    const pools: RoutePool[] = [
      { label: "planted", currency0: HWETH, currency1: HWUSD, fee: 3000, tickSpacing: 60, hooks: PLANTED },
    ];
    const { json } = await findRouteTool(swap, {
      readPools: async () => pools,
      checkHook: recordedVerdicts(),
      registry: emptyRegistry,
      probe: fakeProbe({
        [PLANTED.toLowerCase()]: { sim: "2000000", quoted: "1000000", gapBps: 0, verdict: "clean" },
      }).probe,
    });
    expect(json.best).toBeNull();
    const candidate = (json.candidates as Array<{ tier: string | null; verdict: string }>)[0];
    expect(candidate.verdict).toBe("flagged");
    expect(candidate.tier).toBeNull();
    expect(json.advice).toBe("Do not swap: every known pool for this pair is flagged.");
  });

  test("a clean record with no clean live check is not ranked", async () => {
    const pools: RoutePool[] = [
      { label: "honest hook", currency0: HWETH, currency1: HWUSD, fee: 3000, tickSpacing: 60, hooks: HONEST },
    ];
    const { json } = await findRouteTool(swap, {
      readPools: async () => pools,
      checkHook: recordedVerdicts(),
      reputation: reputationFor({ [HONEST.toLowerCase()]: CLEAN_RECORD }),
      registry: emptyRegistry,
      probe: fakeProbe({
        [HONEST.toLowerCase()]: { sim: "900000", verdict: "unknown", reason: "quoter failed" },
      }).probe,
    });
    expect(json.best).toBeNull();
    expect((json.candidates as Array<{ tier: string | null }>)[0].tier).toBeNull();
  });

  test("unions ENS and registry pools, dedupes by key and labels registry pools", async () => {
    const registry: RegistrySnapshot = {
      address: ZERO_ADDRESS,
      deployed: true,
      entries: [
        { hook: HONEST, registrant: HWETH, registeredAt: 1n, name: "Honest Hook", description: "" },
        { hook: NEW_HOOK, registrant: HWETH, registeredAt: 2n, name: "New Hook", description: "" },
      ],
      pools: new Map([
        [HONEST.toLowerCase(), [{ currency0: HWETH, currency1: HWUSD, fee: 3000, tickSpacing: 60, hooks: HONEST }]],
        [NEW_HOOK.toLowerCase(), [{ currency0: HWETH, currency1: HWUSD, fee: 500, tickSpacing: 10, hooks: NEW_HOOK }]],
      ]),
    };
    const { text, json } = await findRouteTool(swap, {
      readPools: async () => POOLS,
      checkHook: recordedVerdicts({ [NEW_HOOK.toLowerCase()]: "unknown" }),
      reputation: reputationFor({
        [HONEST.toLowerCase()]: CLEAN_RECORD,
        [NEW_HOOK.toLowerCase()]: NO_RECORD,
      }),
      registry: async () => registry,
      probe: fakeProbe({
        ...DEFAULT_OUTPUTS,
        [NEW_HOOK.toLowerCase()]: { sim: "998000", quoted: "998000", gapBps: 0, verdict: "clean" },
      }).probe,
    });
    const candidates = json.candidates as Array<{ label: string; hooks: string; fee: number }>;
    expect(candidates).toHaveLength(4); // no hook, honest, planted, new
    expect(candidates.map((c) => c.label)).toEqual([
      "no hook",
      "disclosed 0.30% fee hook",
      "planted quote-dodging hook",
      'registry: "New Hook" (0x0000…0064)',
    ]);
    expect(candidates.filter((c) => c.hooks === HONEST)).toHaveLength(1);
    expect(json.poolsSource).toBe("ens+registry");
    expect(json.poolsSources).toEqual(["ens", "registry"]);
    expect(text).toContain("Pool list: hookwatch.pools on hookwatch.eth + the HookRegistry (2 hook(s)).");
  });

  test("registry pools can supply the pair when the ENS record is missing", async () => {
    const registry: RegistrySnapshot = {
      address: ZERO_ADDRESS,
      deployed: true,
      entries: [
        { hook: NEW_HOOK, registrant: HWETH, registeredAt: 1n, name: "New Hook", description: "" },
      ],
      pools: new Map([
        [NEW_HOOK.toLowerCase(), [{ currency0: HWETH, currency1: HWUSD, fee: 500, tickSpacing: 10, hooks: NEW_HOOK }]],
      ]),
    };
    const { json } = await findRouteTool(swap, {
      readPools: async () => null,
      bundledPools: [],
      checkHook: recordedVerdicts({ [NEW_HOOK.toLowerCase()]: "unknown" }),
      reputation: reputationFor({ [NEW_HOOK.toLowerCase()]: NO_RECORD }),
      registry: async () => registry,
      probe: fakeProbe({
        [NEW_HOOK.toLowerCase()]: { sim: "998000", quoted: "998000", gapBps: 0, verdict: "clean" },
      }).probe,
    });
    expect(json.poolsSource).toBe("bundled+registry");
    expect((json.candidates as Array<{ label: string }>)[0].label).toBe(
      'registry: "New Hook" (0x0000…0064)',
    );
  });

  test("a failed registry read keeps the ENS pools working", async () => {
    const { json } = await findRouteTool(swap, {
      readPools: async () => POOLS,
      checkHook: recordedVerdicts(),
      registry: async () => {
        throw new Error("registry rpc down");
      },
      probe: fakeProbe().probe,
    });
    expect(json.poolsSource).toBe("ens");
    expect((json.candidates as unknown[]).length).toBe(3);
  });

  test("shows the ENS reputation summary next to each hooked pool", async () => {
    const { text, json } = await findRouteTool(swap, {
      readPools: async () => POOLS,
      checkHook: recordedVerdicts(),
      reputation: reputationFor({
        [HONEST.toLowerCase()]: { ...CLEAN_RECORD, cleanTrades: 4, shortfalls: 1, worstGapBps: 1800 },
        [PLANTED.toLowerCase()]: { status: "flagged", cleanTrades: 0, shortfalls: 1, worstGapBps: 1800, lastProof: 3 },
      }),
      registry: emptyRegistry,
      probe: fakeProbe().probe,
    });
    const candidates = json.candidates as Array<{ label: string; reputation: { cleanTrades: number } | null }>;
    expect(candidates.find((c) => c.label === "disclosed 0.30% fee hook")!.reputation!.cleanTrades).toBe(4);
    expect(text).toContain("Record (disclosed 0.30% fee hook): ENS record: 4 clean trades, 1 shortfall, worst gap 1800 bps.");
    expect(text).toContain("Record (planted quote-dodging hook): ENS record: 0 clean trades, 1 shortfall, worst gap 1800 bps.");
  });

  test("a registry name can never stand in for the no-hook label", async () => {
    const registry: RegistrySnapshot = {
      address: ZERO_ADDRESS,
      deployed: true,
      entries: [
        { hook: NEW_HOOK, registrant: HWETH, registeredAt: 1n, name: "no hook", description: "" },
      ],
      pools: new Map([
        [NEW_HOOK.toLowerCase(), [{ currency0: HWETH, currency1: HWUSD, fee: 500, tickSpacing: 10, hooks: NEW_HOOK }]],
      ]),
    };
    const { text, json } = await findRouteTool(swap, {
      readPools: async () => [],
      bundledPools: [],
      checkHook: recordedVerdicts({ [NEW_HOOK.toLowerCase()]: "unknown" }),
      reputation: reputationFor({ [NEW_HOOK.toLowerCase()]: NO_RECORD }),
      registry: async () => registry,
      probe: fakeProbe({
        [NEW_HOOK.toLowerCase()]: { sim: "998000", quoted: "998000", gapBps: 0, verdict: "clean" },
      }).probe,
    });
    const candidates = json.candidates as Array<{ label: string }>;
    expect(candidates).toHaveLength(1);
    expect(candidates[0].label).toBe('registry: "no hook" (0x0000…0064)');
    expect(candidates[0].label).not.toBe("no hook");
    expect(String(json.advice)).toContain('registry: "no hook"');
  });

  test("quotes in a registry name cannot close the registry label", async () => {
    const registry: RegistrySnapshot = {
      address: ZERO_ADDRESS,
      deployed: true,
      entries: [
        { hook: NEW_HOOK, registrant: HWETH, registeredAt: 1n, name: 'evil" hook `x`', description: "" },
      ],
      pools: new Map([
        [NEW_HOOK.toLowerCase(), [{ currency0: HWETH, currency1: HWUSD, fee: 500, tickSpacing: 10, hooks: NEW_HOOK }]],
      ]),
    };
    const { json } = await findRouteTool(swap, {
      readPools: async () => [],
      bundledPools: [],
      checkHook: recordedVerdicts({ [NEW_HOOK.toLowerCase()]: "unknown" }),
      reputation: reputationFor({ [NEW_HOOK.toLowerCase()]: NO_RECORD }),
      registry: async () => registry,
      probe: fakeProbe({
        [NEW_HOOK.toLowerCase()]: { sim: "998000", quoted: "998000", gapBps: 0, verdict: "clean" },
      }).probe,
    });
    const label = (json.candidates as Array<{ label: string }>)[0].label;
    expect(label).toBe('registry: "evil\' hook \'x\'" (0x0000…0064)');
    expect(label.match(/"/g)).toHaveLength(2);
  });

  test("a failed record read is unreadable, not a no-record live-only tier", async () => {
    const pools: RoutePool[] = [
      { label: "honest hook", currency0: HWETH, currency1: HWUSD, fee: 3000, tickSpacing: 60, hooks: HONEST },
    ];
    const { text, json } = await findRouteTool(swap, {
      readPools: async () => pools,
      checkHook: async () => {
        throw new Error("record rpc down");
      },
      registry: emptyRegistry,
      probe: fakeProbe({
        [HONEST.toLowerCase()]: { sim: "900000", quoted: "900000", gapBps: 0, verdict: "clean" },
      }).probe,
    });
    expect(json.best).toBeNull();
    const candidate = (json.candidates as Array<{
      recordReadFailed: boolean;
      tier: string | null;
      verdict: string;
    }>)[0];
    expect(candidate.recordReadFailed).toBe(true);
    expect(candidate.tier).toBeNull();
    expect(candidate.verdict).toBe("live-clean");
    expect(text).toContain("Record unreadable: honest hook");
    expect(String(json.advice)).toContain("could not read its record");
  });

  test("stops at one overall time budget and keeps the pools it measured", async () => {
    const pools: RoutePool[] = [
      { label: "no hook", currency0: HWETH, currency1: HWUSD, fee: 3000, tickSpacing: 60, hooks: ZERO },
      { label: "slow hook", currency0: HWETH, currency1: HWUSD, fee: 500, tickSpacing: 10, hooks: HONEST },
      { label: "never reached", currency0: HWETH, currency1: HWUSD, fee: 100, tickSpacing: 1, hooks: PLANTED },
    ];
    const probe = async (
      _chainId: number,
      leg: V4Leg,
      amountIn: bigint,
    ): Promise<ProbeStepResult> => {
      if (leg.hooks.toLowerCase() === ZERO) {
        return {
          block: "100",
          amountIn: amountIn.toString(),
          simulated: "997000",
          verdict: "clean",
          reason: "no hook",
        };
      }
      return new Promise(() => {});
    };
    const started = Date.now();
    const { json } = await findRouteTool(swap, {
      readPools: async () => pools,
      checkHook: recordedVerdicts({ [HONEST.toLowerCase()]: "unknown", [PLANTED.toLowerCase()]: "unknown" }),
      reputation: reputationFor({
        [HONEST.toLowerCase()]: NO_RECORD,
        [PLANTED.toLowerCase()]: NO_RECORD,
      }),
      registry: emptyRegistry,
      probe,
      budgetMs: 100,
    });
    expect(Date.now() - started).toBeLessThan(3000);
    const candidates = json.candidates as Array<{
      label: string;
      live: { verdict: string; reason: string };
    }>;
    expect(candidates.find((c) => c.label === "no hook")!.live.verdict).toBe("clean");
    expect(candidates.find((c) => c.label === "slow hook")!.live.verdict).toBe("unknown");
    expect(candidates.find((c) => c.label === "slow hook")!.live.reason).toContain("timed out");
    expect(candidates.find((c) => c.label === "never reached")!.live.reason).toContain(
      "time budget ran out",
    );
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

  test("keeps a dynamic-fee pool instead of silently dropping it", () => {
    const pools = parsePools(
      JSON.stringify([
        {
          label: "dynamic fee",
          currency0: HWETH,
          currency1: HWUSD,
          fee: 0x800000,
          tickSpacing: 1,
          hooks: ZERO,
        },
      ]),
    );
    expect(pools).toHaveLength(1);
    expect(pools![0].fee).toBe(0x800000);
  });

  test("returns null for missing or malformed records", () => {
    expect(parsePools("not json")).toBeNull();
    expect(parsePools("{}")).toBeNull();
    expect(parsePools("[]")).toBeNull();
  });
});

describe("find_route on Base (offline, injected quote)", () => {
  function fakeBaseQuote(json: Record<string, unknown>): NonNullable<FindRouteDeps["safeQuote"]> {
    return (async () => ({
      text: "",
      json: { enabled: true, chainId: 8453, amountOut: "900", advice: "test advice", ...json },
    })) as unknown as NonNullable<FindRouteDeps["safeQuote"]>;
  }

  const baseSwap = { ...swap, chain: "base" as const };

  test("a flagged route is never presented as Best pool", async () => {
    const { text, json } = await findRouteTool(baseSwap, {
      safeQuote: fakeBaseQuote({
        overall: "flagged",
        route: "[v4] 100% = [0.3%] [60] 0x…",
        hooks: [{ hook: PLANTED, verdict: "flagged", source: "sepolia-onchain" }],
        liveCaveat: "simulation caveat",
      }),
    });
    expect(json.best).toBeNull();
    expect(json.overall).toBe("flagged");
    expect(text).not.toContain("Best pool:");
    expect(text).not.toContain("Skipped:");
    expect(text).toContain("goes through flagged hook 0x1913…4044; do not take it");
    expect(String(text)).toContain("Advice: test advice");
  });

  test("an unverified route is not recommended either", async () => {
    const { text, json } = await findRouteTool(baseSwap, {
      safeQuote: fakeBaseQuote({
        overall: "unverified",
        route: "[v4] 100%",
        hooks: [{ hook: PLANTED, verdict: "live-clean", source: "sepolia-onchain" }],
      }),
    });
    expect(json.best).toBeNull();
    expect(text).not.toContain("Best pool:");
    expect(text).toContain("could not be verified");
    expect(text).toContain("cannot recommend it");
  });

  test("a clean route is Best pool, and no live caveat is added without a live check", async () => {
    const { text, json } = await findRouteTool(baseSwap, {
      safeQuote: fakeBaseQuote({
        overall: "clean",
        route: "[v4] 100% = [0.3%] [60] no hook",
        hooks: [{ hook: ZERO, verdict: "clean", source: "no-hook" }],
      }),
    });
    expect((json.best as { label: string }).label).toContain("[v4] 100%");
    expect(text).toContain("Best pool: ");
    // Finding 6 (nit): no live check ran, so the simulation caveat must not appear.
    expect(text).not.toContain("not the on-chain ShortfallProof");
  });

  test("adds the live caveat only when the quote ran a live check", async () => {
    const { text } = await findRouteTool(baseSwap, {
      safeQuote: fakeBaseQuote({
        overall: "clean",
        route: "[v4] 100%",
        hooks: [{ hook: ZERO, verdict: "clean", source: "no-hook" }],
        liveCaveat: "simulation caveat",
      }),
    });
    expect(text).toContain("not the on-chain ShortfallProof");
  });
});
