import { describe, expect, test } from "bun:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import {
  hookWatchAbi,
  hookEnsName,
  checkHook,
  guardedSwap,
  listProofs,
  watchShortfalls,
  mergeVerdict,
  ShortfallError,
  TEXT_KEYS,
  type EnsTextReader,
  type HookRecord,
  type PoolKey,
  type ShortfallProof,
} from "../src/index.js";
import { parseArgs } from "../src/cli.js";

const HOOK = "0x191339C561F3cd9e05e71C235859467F3d544044" as Address;
const OTHER_HOOK = "0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044" as Address;
const HOOK_WATCH = "0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB" as Address;
const TRADER = "0xA9B480C2694aa3F16cd109FCD2C91aCbf3BC689F" as Address;
const TOKEN_IN = "0x235d1212952700b41e41D85564e4b6934cF4b2Bb" as Address;
const TOKEN_OUT = "0xBFF633e3b4e1F0C9bD76F734062AeD0fa677ce8E" as Address;
const POOL_ID = "0x7cea72fb59b9ae62e85acffba558b7d7194a8bbee8af52342b70953db23484c3" as Hex;

const POOL: PoolKey = {
  currency0: TOKEN_IN,
  currency1: TOKEN_OUT,
  fee: 3000,
  tickSpacing: 60,
  hooks: HOOK,
};

type RecordHandler = (functionName: string, args?: readonly unknown[]) => Promise<unknown>;

function fakeClient(opts: {
  chainId?: number;
  onRead?: RecordHandler;
  receiptLogs?: readonly {
    address: Address;
    topics: readonly Hex[];
    data: Hex;
  }[];
  onWrite?: (args: unknown) => Promise<Hex>;
} = {}) {
  const reads: string[] = [];
  const writes: unknown[] = [];
  const client = {
    getChainId: async () => opts.chainId ?? 11155111,
    readContract: async (args: { functionName: string; args?: readonly unknown[] }) => {
      reads.push(args.functionName);
      if (!opts.onRead) throw new Error(`unexpected read ${args.functionName}`);
      return opts.onRead(args.functionName, args.args);
    },
    waitForTransactionReceipt: async () => ({
      status: "success",
      logs: opts.receiptLogs ?? [],
    }),
  } as unknown as PublicClient;
  const wallet = {
    account: { address: TRADER },
    chain: null,
    transport: {},
    writeContract: async (args: unknown) => {
      writes.push(args);
      if (opts.onWrite) return opts.onWrite(args);
      return "0xswap" as Hex;
    },
  } as unknown as WalletClient;
  return { client, wallet, reads, writes };
}

const record = (over: Partial<HookRecord> = {}): HookRecord => ({
  cleanTrades: 0n,
  shortfalls: 0n,
  worstGapBps: 0n,
  lastShortfallBlock: 0n,
  ...over,
});

function ensReader(texts: Partial<Record<string, string>> | null): EnsTextReader {
  return async (_name, key) => texts?.[key] ?? null;
}

function textRecords(over: Partial<Record<string, string>> = {}): Record<string, string> {
  return {
    [TEXT_KEYS.status]: "clean",
    [TEXT_KEYS.clean]: "0",
    [TEXT_KEYS.shortfalls]: "0",
    [TEXT_KEYS.worstGapBps]: "0",
    [TEXT_KEYS.lastProof]: "",
    ...over,
  };
}

function guardedSwapLogs(quoted = 1000n, settled = 820n, clean = false, proofId?: bigint) {
  const topics = encodeEventTopics({
    abi: hookWatchAbi,
    eventName: "GuardedSwap",
    args: { hook: HOOK, poolId: POOL_ID, trader: TRADER },
  }) as readonly Hex[];
  const data = encodeAbiParameters(
    [{ type: "uint256" }, { type: "uint256" }, { type: "bool" }],
    [quoted, settled, clean],
  );
  const logs: { address: Address; topics: readonly Hex[]; data: Hex }[] = [
    { address: HOOK_WATCH, topics, data },
  ];
  if (proofId !== undefined) {
    logs.push({
      address: HOOK_WATCH,
      topics: encodeEventTopics({
        abi: hookWatchAbi,
        eventName: "ShortfallRecorded",
        args: { proofId, hook: HOOK, poolId: POOL_ID },
      }) as readonly Hex[],
      data: encodeAbiParameters([{ type: "uint256" }], [1800n]),
    });
  }
  return logs;
}

describe("hookEnsName", () => {
  test("lowercases the hook and drops 0x", () => {
    expect(hookEnsName(HOOK)).toBe("191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth");
    expect(hookEnsName(HOOK.toUpperCase().replace("0X", "0x"))).toBe(
      "191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth",
    );
  });

  test("honours a custom namespace and rejects bad addresses", () => {
    expect(hookEnsName(HOOK, "Hooks.Example.eth")).toBe(
      "191339c561f3cd9e05e71c235859467f3d544044.hooks.example.eth",
    );
    expect(() => hookEnsName("0x1234")).toThrow(/invalid hook address/);
  });
});

describe("checkHook", () => {
  test("merges ENS and on-chain into a flagged verdict, chain numbers win", async () => {
    const { client } = fakeClient({
      onRead: async (fn) => {
        if (fn === "record") return record({ cleanTrades: 4n, shortfalls: 1n, worstGapBps: 1800n });
        throw new Error(`unexpected ${fn}`);
      },
    });
    const result = await checkHook(HOOK, {
      publicClient: client,
      hookWatch: HOOK_WATCH,
      ensReader: ensReader(textRecords({ [TEXT_KEYS.status]: "flagged", [TEXT_KEYS.shortfalls]: "1" })),
    });
    expect(result.status).toBe("flagged");
    expect(result.cleanTrades).toBe(4);
    expect(result.shortfalls).toBe(1);
    expect(result.worstGapBps).toBe(1800);
    expect(result.lastProof).toBeNull();
    expect(result.source).toBe("ens+onchain");
  });

  test("a stale clean ENS record cannot hide an on-chain shortfall", async () => {
    const { client } = fakeClient({
      onRead: async (fn) => (fn === "record" ? record({ shortfalls: 1n, worstGapBps: 1800n }) : null),
    });
    const result = await checkHook(HOOK, {
      publicClient: client,
      hookWatch: HOOK_WATCH,
      ensReader: ensReader(textRecords({ [TEXT_KEYS.status]: "clean" })),
    });
    expect(result.status).toBe("flagged");
    expect(result.source).toBe("ens+onchain");
  });

  test("falls back to ENS when the on-chain read fails", async () => {
    const { client } = fakeClient({
      onRead: async () => {
        throw new Error("no code");
      },
    });
    const warnings: string[] = [];
    const result = await checkHook(HOOK, {
      publicClient: client,
      hookWatch: HOOK_WATCH,
      warn: (message) => warnings.push(message),
      ensReader: ensReader(textRecords({ [TEXT_KEYS.status]: "flagged", [TEXT_KEYS.lastProof]: "7" })),
    });
    expect(result.status).toBe("flagged");
    expect(result.source).toBe("ens");
    expect(result.lastProof).toBe(7);
    expect(warnings.length).toBe(1);
  });

  test("no ENS and no on-chain trades means unknown, not clean", async () => {
    const { client } = fakeClient({ onRead: async (fn) => (fn === "record" ? record() : null) });
    const result = await checkHook(HOOK, {
      publicClient: client,
      hookWatch: HOOK_WATCH,
      ensReader: ensReader(null),
    });
    expect(result.status).toBe("unknown");
    expect(result.source).toBe("onchain");
    expect(result.cleanTrades).toBe(0);
  });

  test("scans on-chain proofs for lastProof when ENS is absent", async () => {
    const { client } = fakeClient({
      onRead: async (fn, args) => {
        if (fn === "record") return record({ shortfalls: 1n, worstGapBps: 1800n });
        if (fn === "proofCount") return 2n;
        if (fn === "proof") return { hook: args?.[0] === 1n ? HOOK : OTHER_HOOK };
        throw new Error(`unexpected ${fn}`);
      },
    });
    const result = await checkHook(HOOK, {
      publicClient: client,
      hookWatch: HOOK_WATCH,
      ensReader: ensReader(null),
    });
    expect(result.status).toBe("flagged");
    expect(result.lastProof).toBe(1);
    expect(result.source).toBe("onchain");
  });

  test("a clean on-chain record needs no ENS to say clean", async () => {
    const { client } = fakeClient({
      onRead: async (fn) => (fn === "record" ? record({ cleanTrades: 3n }) : null),
    });
    const result = await checkHook(HOOK, {
      publicClient: client,
      hookWatch: HOOK_WATCH,
      ensReader: ensReader(null),
      noEns: true,
    });
    expect(result.status).toBe("clean");
    expect(result.source).toBe("onchain");
    expect(result.cleanTrades).toBe(3);
  });

  test("mergeVerdict: ENS ahead of an empty chain still resolves from ENS", () => {
    const merged = mergeVerdict({
      ens: {
        name: "x",
        record: { status: "clean", clean: 5, shortfalls: 0, worstGapBps: 0, lastProof: null },
      },
      chain: record(),
    });
    expect(merged.status).toBe("clean");
    expect(merged.cleanTrades).toBe(5);
    expect(merged.source).toBe("ens+onchain");
  });
});

describe("guardedSwap", () => {
  const swapArgs = {
    key: POOL,
    zeroForOne: true,
    amountIn: 500n,
    minOut: 0n,
    hookWatch: HOOK_WATCH,
  };

  test("approves exactly amountIn when the allowance is short, then parses the receipt", async () => {
    const { client, wallet, writes } = fakeClient({
      onRead: async (fn) => {
        if (fn === "allowance") return 0n;
        throw new Error(`unexpected ${fn}`);
      },
      receiptLogs: guardedSwapLogs(1000n, 820n, false, 0n),
    });
    const result = await guardedSwap(wallet, { ...swapArgs, publicClient: client });
    expect(result).toEqual({
      quoted: 1000n,
      settled: 820n,
      clean: false,
      proofId: 0,
      txHash: "0xswap",
    });
    expect(writes.length).toBe(2);
    const approve = writes[0] as { functionName: string; args: unknown[] };
    expect(approve.functionName).toBe("approve");
    expect(approve.args).toEqual([HOOK_WATCH, 500n]);
    const swap = writes[1] as { functionName: string; args: unknown[] };
    expect(swap.functionName).toBe("guardedSwap");
    expect(swap.args[4]).toBe(1); // Protect by default
  });

  test("skips the approval when the allowance already covers the swap", async () => {
    const { client, wallet, writes } = fakeClient({
      onRead: async (fn) => (fn === "allowance" ? 1_000n : null),
      receiptLogs: guardedSwapLogs(1000n, 1000n, true),
    });
    const result = await guardedSwap(wallet, { ...swapArgs, publicClient: client });
    expect(result.clean).toBe(true);
    expect(writes.length).toBe(1);
    expect((writes[0] as { functionName: string }).functionName).toBe("guardedSwap");
  });

  test("allows a plain local anvil chain (31337)", async () => {
    const { client, wallet } = fakeClient({
      chainId: 31337,
      onRead: async (fn) => (fn === "allowance" ? 1_000n : null),
      receiptLogs: guardedSwapLogs(1000n, 1000n, true),
    });
    const result = await guardedSwap(wallet, { ...swapArgs, publicClient: client });
    expect(result.clean).toBe(true);
  });

  test("refuses chainId 1 before any write", async () => {
    const { client, wallet, writes } = fakeClient({
      chainId: 1,
      onRead: async () => {
        throw new Error("should not read");
      },
    });
    await expect(guardedSwap(wallet, { ...swapArgs, publicClient: client })).rejects.toThrow(
      /chainId 1/,
    );
    expect(writes.length).toBe(0);
  });

  test("turns a Shortfall revert into ShortfallError with the contract's numbers", async () => {
    const { client, wallet } = fakeClient({
      chainId: 11155111,
      onRead: async (fn) => (fn === "allowance" ? 1_000n : null),
      onWrite: async (args) => {
        const fn = (args as { functionName: string }).functionName;
        if (fn === "guardedSwap") {
          throw { cause: { data: { errorName: "Shortfall", args: [HOOK, 1000n, 800n] } } };
        }
        return "0xapprove" as Hex;
      },
    });
    try {
      await guardedSwap(wallet, { ...swapArgs, publicClient: client });
      throw new Error("expected a ShortfallError");
    } catch (error) {
      expect(error).toBeInstanceOf(ShortfallError);
      expect((error as ShortfallError).quoted).toBe(1000n);
      expect((error as ShortfallError).settled).toBe(800n);
      expect((error as ShortfallError).hook).toBe(HOOK);
    }
  });

  test("refuses a receipt without a GuardedSwap event", async () => {
    const { client, wallet } = fakeClient({
      onRead: async (fn) => (fn === "allowance" ? 1_000n : null),
      receiptLogs: [],
    });
    await expect(guardedSwap(wallet, { ...swapArgs, publicClient: client })).rejects.toThrow(
      /no GuardedSwap event/,
    );
  });
});

describe("listProofs / watchShortfalls", () => {
  const rawProof = (): Record<string, unknown> => ({
    hook: HOOK,
    poolId: POOL_ID,
    trader: TRADER,
    zeroForOne: true,
    amountIn: 500n,
    quoted: 1000n,
    settled: 820n,
    blockNumber: 42n,
  });

  test("reads every proof and computes the gap", async () => {
    const { client } = fakeClient({
      onRead: async (fn) => {
        if (fn === "proofCount") return 2n;
        if (fn === "proof") return rawProof();
        throw new Error(`unexpected ${fn}`);
      },
    });
    const proofs = await listProofs({ publicClient: client, hookWatch: HOOK_WATCH });
    expect(proofs.length).toBe(2);
    expect(proofs[0].proofId).toBe(0);
    expect(proofs[1].proofId).toBe(1);
    expect(proofs[0].gapBps).toBe(1800);
    expect(proofs[0].quoted).toBe(1000n);
    expect(proofs[0].settled).toBe(820n);
  });

  test("watchShortfalls emits existing proofs from `from` and can stop", async () => {
    const { client } = fakeClient({
      onRead: async (fn) => {
        if (fn === "proofCount") return 1n;
        if (fn === "proof") return rawProof();
        throw new Error(`unexpected ${fn}`);
      },
    });
    const seen: ShortfallProof[] = [];
    const stop = await new Promise<() => void>((resolve) => {
      const stopFn = watchShortfalls(
        (proof) => {
          seen.push(proof);
          resolve(stopFn);
        },
        { publicClient: client, hookWatch: HOOK_WATCH, from: 0, pollMs: 5 },
      );
      setTimeout(() => resolve(stopFn), 500);
    });
    stop();
    expect(seen.length).toBe(1);
    expect(seen[0].gapBps).toBe(1800);
  });
});

describe("parseArgs", () => {
  test("splits flags, values and positionals", () => {
    const parsed = parseArgs(["swap", "--pool", "quoteDodging", "--dry", "--json", "--amount", "0.01"]);
    expect(parsed.positionals).toEqual(["swap"]);
    expect(parsed.flags).toEqual({ pool: "quoteDodging", dry: true, json: true, amount: "0.01" });
  });
});
