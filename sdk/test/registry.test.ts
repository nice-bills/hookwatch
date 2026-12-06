import { describe, expect, test } from "bun:test";
import { decodeFunctionData, type Address, type PublicClient } from "viem";
import {
  RegistryValidationError,
  getHookEntry,
  hookRegistryAbi,
  listHooks,
  registerHookCalldata,
  validateRegistration,
  type HookCheck,
  type HookRegistryEntry,
  type PoolKey,
} from "../src/index.js";

const REGISTRY = "0xc462Ba172F57e8A8a735a4e9DAD296E1C550Bd2d" as Address;
const HOOK = "0x191339C561F3cd9e05e71C235859467F3d544044" as Address;
const OTHER_HOOK = "0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044" as Address;
const TOKEN0 = "0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB" as Address;
const TOKEN1 = "0xBFF633e3b4e1F0C9bD76F734062AeD0fa677ce8E" as Address;

const pool = (over: Partial<PoolKey> = {}): PoolKey => ({
  currency0: TOKEN0,
  currency1: TOKEN1,
  fee: 3000,
  tickSpacing: 60,
  hooks: HOOK,
  ...over,
});

const entry = (over: Partial<HookRegistryEntry> = {}): HookRegistryEntry => ({
  hook: HOOK,
  registrant: "0xA9B480C2694aa3F16cd109FCD2C91aCbf3BC689F" as Address,
  registeredAt: 1_767_225_600,
  name: "Planted quote-dodger",
  description: "Returns less than it quotes.",
  ...over,
});

const check = (status: "clean" | "flagged" | "unknown"): HookCheck => ({
  hook: HOOK,
  status,
  cleanTrades: status === "clean" ? 3 : 0,
  shortfalls: status === "flagged" ? 1 : 0,
  worstGapBps: status === "flagged" ? 1800 : 0,
  lastProof: status === "flagged" ? 0 : null,
  source: "onchain",
  ensName: "191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth",
});

function fakeRegistry(
  entries: HookRegistryEntry[],
  pools: Record<string, PoolKey[]> = {},
): { client: PublicClient; calls: { functionName: string; args?: readonly unknown[] }[] } {
  const calls: { functionName: string; args?: readonly unknown[] }[] = [];
  const client = {
    readContract: async (request: { functionName: string; args?: readonly unknown[] }) => {
      calls.push(request);
      switch (request.functionName) {
        case "count":
          return BigInt(entries.length);
        case "entryAt": {
          const index = Number(request.args?.[0] ?? 0);
          return entries[index];
        }
        case "entryOf": {
          const hook = String(request.args?.[0]).toLowerCase();
          const found = entries.find((row) => row.hook.toLowerCase() === hook);
          return [found ?? {}, found !== undefined];
        }
        case "poolsOf": {
          const hook = String(request.args?.[0]).toLowerCase();
          return pools[hook] ?? [];
        }
        default:
          throw new Error(`unexpected read ${request.functionName}`);
      }
    },
  } as unknown as PublicClient;
  return { client, calls };
}

describe("registerHookCalldata", () => {
  test("encodes register(hook,name,description,pools) and targets the registry", () => {
    const keys = [pool(), pool({ fee: 500, tickSpacing: 10 })];
    const { to, data } = registerHookCalldata({
      hook: HOOK,
      name: "Quote dodger",
      description: "Settles below its quote",
      pools: keys,
      registry: REGISTRY,
    });
    expect(to).toBe(REGISTRY);
    expect(data.startsWith("0x")).toBe(true);
    const decoded = decodeFunctionData({ abi: hookRegistryAbi, data });
    expect(decoded.functionName).toBe("register");
    const [hook, name, description, pools] = decoded.args as unknown as [
      Address,
      string,
      string,
      readonly PoolKey[],
    ];
    expect(hook).toBe(HOOK);
    expect(name).toBe("Quote dodger");
    expect(description).toBe("Settles below its quote");
    expect(pools.length).toBe(2);
    expect(pools[0]).toEqual({
      currency0: TOKEN0,
      currency1: TOKEN1,
      fee: 3000,
      tickSpacing: 60,
      hooks: HOOK,
    });
    expect(pools[1].fee).toBe(500);
  });

  test("checksums addresses and defaults the description to empty", () => {
    const lower = HOOK.toLowerCase();
    const { data } = registerHookCalldata({ hook: lower, name: "x", registry: REGISTRY });
    const decoded = decodeFunctionData({ abi: hookRegistryAbi, data });
    const [hook, , description] = decoded.args as unknown as [Address, string, string];
    expect(hook).toBe(HOOK);
    expect(description).toBe("");
  });

  test("accepts a 32-byte name and a 280-byte description", () => {
    expect(() =>
      registerHookCalldata({ hook: HOOK, name: "a".repeat(32), description: "d".repeat(280), registry: REGISTRY }),
    ).not.toThrow();
  });

  test("accepts exactly 16 pools", () => {
    const keys = Array.from({ length: 16 }, (_, i) => pool({ fee: 100 * (i + 1) }));
    expect(() => registerHookCalldata({ hook: HOOK, name: "x", pools: keys, registry: REGISTRY })).not.toThrow();
  });
});

describe("validateRegistration (contract rules, offline)", () => {
  const rejects = (input: Parameters<typeof registerHookCalldata>[0], code: RegistryValidationError["code"]) => {
    try {
      registerHookCalldata({ registry: REGISTRY, ...input });
      throw new Error("expected a RegistryValidationError");
    } catch (error) {
      expect(error).toBeInstanceOf(RegistryValidationError);
      expect((error as RegistryValidationError).code).toBe(code);
    }
  };

  test("empty name", () => rejects({ hook: HOOK, name: "" }, "EmptyName"));

  test("name over 32 bytes", () => rejects({ hook: HOOK, name: "a".repeat(33) }, "NameTooLong"));

  test("name length is bytes, not characters", () =>
    expect(() => validateRegistration({ hook: HOOK, name: "é".repeat(17) })).toThrow(/NameTooLong/));

  test("description over 280 bytes", () =>
    rejects({ hook: HOOK, name: "x", description: "d".repeat(281) }, "DescriptionTooLong"));

  test("more than 16 pools", () => {
    const keys = Array.from({ length: 17 }, (_, i) => pool({ fee: 100 * (i + 1) }));
    rejects({ hook: HOOK, name: "x", pools: keys }, "TooManyPools");
  });

  test("a pool owned by another hook", () =>
    rejects({ hook: HOOK, name: "x", pools: [pool({ hooks: OTHER_HOOK })] }, "HookMismatch"));

  test("the same pool twice", () =>
    rejects({ hook: HOOK, name: "x", pools: [pool(), pool()] }, "DuplicatePool"));

  test("unsorted or equal currencies", () => {
    rejects(
      { hook: HOOK, name: "x", pools: [pool({ currency0: TOKEN1, currency1: TOKEN0 })] },
      "InvalidPoolKey",
    );
    rejects(
      { hook: HOOK, name: "x", pools: [pool({ currency0: TOKEN0, currency1: TOKEN0 })] },
      "InvalidPoolKey",
    );
  });

  test("bad address, zero hook and bad fee/tickSpacing", () => {
    rejects({ hook: "0x1234", name: "x" }, "InvalidAddress");
    rejects({ hook: "0x0000000000000000000000000000000000000000", name: "x" }, "HookHasNoCode");
    rejects({ hook: HOOK, name: "x", pools: [pool({ fee: 1_000_001 })] }, "InvalidPoolKey");
    rejects({ hook: HOOK, name: "x", pools: [pool({ tickSpacing: 0 })] }, "InvalidPoolKey");
  });

  test("returns checksummed, normalised values", () => {
    const clean = validateRegistration({
      hook: HOOK.toLowerCase(),
      name: "x",
      pools: [pool({ hooks: HOOK.toLowerCase() as Address })],
    });
    expect(clean.hook).toBe(HOOK);
    expect(clean.pools[0].hooks).toBe(HOOK);
  });
});

describe("listHooks", () => {
  test("reads every entry with pools and ENS names, no status unless asked", async () => {
    let checked = 0;
    const { client, calls } = fakeRegistry(
      [entry(), entry({ hook: OTHER_HOOK, name: "Disclosed 0.30% fee" })],
      { [HOOK.toLowerCase()]: [pool()] },
    );
    const rows = await listHooks({
      registry: REGISTRY,
      publicClient: client,
      check: async () => {
        checked += 1;
        return check("flagged");
      },
    });
    expect(rows.length).toBe(2);
    expect(rows[0].hook).toBe(HOOK);
    expect(rows[0].pools.length).toBe(1);
    expect(rows[0].pools[0].fee).toBe(3000);
    expect(rows[0].ensName).toBe("191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth");
    expect(rows[0].registeredAt).toBe(1_767_225_600);
    expect(rows[1].pools).toEqual([]);
    expect(rows[0].check).toBeNull();
    expect(checked).toBe(0);
    expect(calls.filter((call) => call.functionName === "entryAt").length).toBe(2);
  });

  test("checkStatus attaches one verdict per hook and keeps the row when a check fails", async () => {
    const { client } = fakeRegistry([entry(), entry({ hook: OTHER_HOOK })]);
    const warnings: string[] = [];
    const seen: Address[] = [];
    const rows = await listHooks({
      registry: REGISTRY,
      publicClient: client,
      checkStatus: true,
      noEns: true,
      warn: (message) => warnings.push(message),
      check: async (hook) => {
        seen.push(hook);
        if (hook === OTHER_HOOK) throw new Error("rpc down");
        return check("flagged");
      },
    });
    expect(rows[0].check?.status).toBe("flagged");
    expect(rows[1].check).toBeNull();
    expect(seen).toEqual([HOOK, OTHER_HOOK]);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toMatch(/status check failed/);
  });
});

describe("getHookEntry", () => {
  test("returns the entry, pools and ENS name", async () => {
    const { client } = fakeRegistry([entry()], { [HOOK.toLowerCase()]: [pool()] });
    const row = await getHookEntry(HOOK.toLowerCase(), { registry: REGISTRY, publicClient: client });
    expect(row?.hook).toBe(HOOK);
    expect(row?.name).toBe("Planted quote-dodger");
    expect(row?.pools.length).toBe(1);
    expect(row?.check).toBeNull();
  });

  test("returns null for an unlisted hook and reads no pools", async () => {
    const { client, calls } = fakeRegistry([]);
    const row = await getHookEntry(HOOK, { registry: REGISTRY, publicClient: client });
    expect(row).toBeNull();
    expect(calls.some((call) => call.functionName === "poolsOf")).toBe(false);
  });
});
