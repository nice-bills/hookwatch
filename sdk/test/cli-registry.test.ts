import { describe, expect, test } from "bun:test";
import { decodeFunctionData, type Address, type Hex, type PublicClient } from "viem";
import {
  hookRegistryAbi,
  type HookCheck,
  type ListHooksOptions,
  type ListedHook,
  type PoolKey,
} from "../src/index.js";
import {
  collectFlagValues,
  formatHooksTable,
  main,
  parsePoolSpec,
  type CliIO,
} from "../src/cli.js";

const REGISTRY = "0xc462Ba172F57e8A8a735a4e9DAD296E1C550Bd2d" as Address;
const HOOK = "0x191339C561F3cd9e05e71C235859467F3d544044" as Address;
const OTHER_HOOK = "0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044" as Address;
const TOKEN0 = "0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB" as Address;
const TOKEN1 = "0xBFF633e3b4e1F0C9bD76F734062AeD0fa677ce8E" as Address;
const RPC = "https://ethereum-sepolia-rpc.publicnode.com";

const POOL: PoolKey = {
  currency0: TOKEN0,
  currency1: TOKEN1,
  fee: 3000,
  tickSpacing: 60,
  hooks: HOOK,
};

function hookCheck(status: "clean" | "flagged" | "unknown"): HookCheck {
  return {
    hook: HOOK,
    status,
    cleanTrades: status === "clean" ? 3 : 0,
    shortfalls: status === "flagged" ? 1 : 0,
    worstGapBps: status === "flagged" ? 1800 : 0,
    lastProof: null,
    source: "onchain",
    ensName: "191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth",
  };
}

function row(over: Partial<ListedHook>): ListedHook {
  return {
    hook: HOOK,
    registrant: "0xA9B480C2694aa3F16cd109FCD2C91aCbf3BC689F" as Address,
    registeredAt: 1_767_225_600,
    name: "Planted quote-dodger",
    description: "Settles below its quote.",
    pools: [],
    ensName: "191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth",
    check: null,
    ...over,
  };
}

function capture(): { io: CliIO; lines: string[]; errors: string[]; text: () => string } {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    io: { log: (line) => lines.push(line), error: (line) => errors.push(line) },
    lines,
    errors,
    text: () => lines.join("\n"),
  };
}

/** A client whose reads never run; listHooks is always injected in these tests. */
const offlineClient = (() => ({})) as unknown as (rpcUrl: string) => PublicClient;

describe("formatHooksTable", () => {
  test("renders aligned columns: name, hook, ENS name, status, pools", () => {
    const table = formatHooksTable([
      row({ pools: [POOL], check: hookCheck("flagged") }),
      row({
        hook: OTHER_HOOK,
        name: "Disclosed 0.30% fee",
        ensName: "fe0f9f28128bfcbb1f4e3da46a68faa510490044.hooks.hookwatch.eth",
        check: hookCheck("clean"),
        pools: [POOL, POOL],
      }),
    ]);
    const lines = table.split("\n");
    expect(lines.length).toBe(3);
    const header = lines[0].split(/\s{2,}/);
    expect(header).toEqual(["NAME", "HOOK", "ENS NAME", "STATUS", "POOLS"]);
    expect(lines[1].split(/\s{2,}/)).toEqual([
      "Planted quote-dodger",
      HOOK,
      "191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth",
      "flagged",
      "1",
    ]);
    expect(lines[2].split(/\s{2,}/)).toEqual([
      "Disclosed 0.30% fee",
      OTHER_HOOK,
      "fe0f9f28128bfcbb1f4e3da46a68faa510490044.hooks.hookwatch.eth",
      "clean",
      "2",
    ]);
    // Columns line up: each cell starts where its header starts.
    expect(lines[1].indexOf(HOOK)).toBe(lines[0].indexOf("HOOK"));
    expect(lines[1].indexOf("flagged")).toBe(lines[0].indexOf("STATUS"));
  });

  test("an unchecked or failed status renders as -", () => {
    const table = formatHooksTable([row({})]);
    expect(table.split("\n")[1].split(/\s{2,}/)[3]).toBe("-");
  });

  test("empty registry says so without throwing", () => {
    expect(formatHooksTable([])).toContain("(no hooks listed)");
    expect(formatHooksTable([]).split("\n")[0]).toContain("NAME");
  });
});

describe("hooks command", () => {
  test("prints the directory table and checks status via the on-chain record by default", async () => {
    const rows = [row({ pools: [POOL], check: hookCheck("flagged") })];
    let captured: ListHooksOptions | undefined;
    const { io, text } = capture();
    const code = await main(["hooks", "--registry", REGISTRY, "--rpc", RPC], io, {
      createClient: offlineClient,
      listHooks: async (opts) => {
        captured = opts;
        return rows;
      },
    });
    expect(code).toBe(0);
    expect(text()).toBe(formatHooksTable(rows));
    expect(captured?.checkStatus).toBe(true);
    expect(captured?.noEns).toBe(true);
    expect(captured?.registry).toBe(REGISTRY);
    expect(captured?.publicClient).toBeDefined();
  });

  test("--no-check skips verdicts; --ens reads the ENS mirror", async () => {
    let captured: { checkStatus?: boolean; noEns?: boolean } | undefined;
    const { io } = capture();
    await main(["hooks", "--no-check", "--ens", "--registry", REGISTRY], io, {
      createClient: offlineClient,
      listHooks: async (opts) => {
        captured = opts;
        return [row({})];
      },
    });
    expect(captured?.checkStatus).toBe(false);
    expect(captured?.noEns).toBe(false);
  });

  test("--json prints the rows as JSON", async () => {
    const rows = [row({ pools: [POOL], check: hookCheck("clean") })];
    const { io, text } = capture();
    await main(["hooks", "--json", "--registry", REGISTRY], io, {
      createClient: offlineClient,
      listHooks: async () => rows,
    });
    const parsed = JSON.parse(text()) as ListedHook[];
    expect(parsed.length).toBe(1);
    expect(parsed[0].hook).toBe(HOOK);
    expect(parsed[0].check?.status).toBe("clean");
    expect(parsed[0].pools.length).toBe(1);
  });
});

describe("register command", () => {
  const baseArgs = [
    "register",
    "--hook",
    HOOK,
    "--name",
    "Quote dodger",
    "--description",
    "Settles below its quote",
    "--registry",
    REGISTRY,
    "--rpc",
    RPC,
  ];

  test("prints unsigned calldata and a cast send example, never a signature", async () => {
    const { io, text } = capture();
    const code = await main([...baseArgs, "--pool", `${TOKEN0},${TOKEN1},3000,60`], io);
    expect(code).toBe(0);
    const output = text();
    expect(output).toContain("unsigned calldata");
    expect(output).toContain(`registry      ${REGISTRY}`);
    expect(output).toContain(`cast send ${REGISTRY} 0x`);
    expect(output).toContain(`--rpc-url ${RPC}`);
    expect(output).not.toMatch(/private-key|PRIVATE_KEY|signed tx/i);

    const data = output.match(/^data\s+(0x[0-9a-f]+)$/m)?.[1] as Hex;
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
    expect(pools.length).toBe(1);
    expect(pools[0].hooks).toBe(HOOK);
  });

  test("accepts repeated --pool flags and prints JSON with pool ids", async () => {
    const { io, text } = capture();
    await main(
      [
        ...baseArgs,
        "--json",
        "--pool",
        `${TOKEN0},${TOKEN1},3000,60`,
        "--pool",
        `${TOKEN0},${TOKEN1},500,10`,
      ],
      io,
    );
    const parsed = JSON.parse(text()) as {
      to: Address;
      data: Hex;
      pools: PoolKey[];
      poolIds: Hex[];
      cast: string;
    };
    expect(parsed.to).toBe(REGISTRY);
    expect(parsed.pools.length).toBe(2);
    expect(parsed.poolIds.length).toBe(2);
    expect(parsed.poolIds[0]).toMatch(/^0x[0-9a-f]{64}$/);
    expect(parsed.cast.startsWith(`cast send ${REGISTRY} 0x`)).toBe(true);
    const decoded = decodeFunctionData({ abi: hookRegistryAbi, data: parsed.data });
    expect((decoded.args as unknown as [Address, string, string, readonly PoolKey[]])[3].length).toBe(2);
  });

  test("refuses invalid input before printing any calldata", async () => {
    const { io, text } = capture();
    await expect(
      main([...baseArgs, "--name", "a".repeat(33)], io),
    ).rejects.toThrow(/NameTooLong/);
    expect(text()).toBe("");
    await expect(
      main([...baseArgs, "--pool", "0xonly,two,parts"], io),
    ).rejects.toThrow(/currency0,currency1,fee,tickSpacing/);
    expect(text()).toBe("");
  });

  test("requires --hook and --name", async () => {
    const { io } = capture();
    await expect(main(["register", "--name", "x"], io)).rejects.toThrow(/--hook is required/);
    await expect(main(["register", "--hook", HOOK], io)).rejects.toThrow(/--name is required/);
  });
});

describe("parse helpers", () => {
  test("parsePoolSpec builds a PoolKey with the hook attached", () => {
    expect(parsePoolSpec(`${TOKEN0}, ${TOKEN1}, 3000, 60`, HOOK)).toEqual(POOL);
  });

  test("parsePoolSpec rejects a wrong arity", () => {
    expect(() => parsePoolSpec("a,b,c", HOOK)).toThrow(/currency0,currency1,fee,tickSpacing/);
  });

  test("collectFlagValues keeps every repeat, in order", () => {
    expect(
      collectFlagValues(["register", "--pool", "a", "--name", "x", "--pool", "b"], "pool"),
    ).toEqual(["a", "b"]);
    expect(collectFlagValues(["register", "--pool"], "pool")).toEqual([]);
  });
});
