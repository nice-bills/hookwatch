import { describe, expect, test } from "bun:test";
import type { PublicClient } from "viem";
import {
  bundledGovernedData,
  governedStatusTool,
  type GovernedStatusDeps,
} from "../src/governed.js";

/**
 * Offline: the Sepolia RPC client is a recorder that answers from fixtures. The bundled
 * deployment copy is read from mcp/data/governed.sepolia.json, so its shape is covered too.
 */
const DATA = bundledGovernedData();
const NOW_MS = 1_800_000_000_000;
const NOW_SEC = BigInt(Math.floor(NOW_MS / 1000));
const RELEASE = NOW_SEC + 3_600n;
const ONE = 10n ** 18n;

type MockOptions = {
  cap?: bigint;
  hwETH?: bigint;
  hwUSD?: bigint;
  pending?: bigint[];
  failHwUSD?: boolean;
  failPending?: boolean;
  failLogs?: boolean;
};

function fakeClient(options: MockOptions = {}) {
  const reads: string[] = [];
  const client = {
    readContract: async (args: {
      address: string;
      functionName: string;
      args?: readonly unknown[];
    }) => {
      reads.push(args.functionName);
      switch (args.functionName) {
        case "routineCap":
          return options.cap ?? ONE;
        case "balanceOf":
          if (args.address.toLowerCase() === DATA.tokens.hwETH.toLowerCase()) return options.hwETH ?? 10n * ONE;
          if (options.failHwUSD) throw new Error("hwUSD RPC failed");
          return options.hwUSD ?? 3n * ONE;
        case "getTimeLockPeriodSec":
          return 86_400n;
        case "getPendingTransactions":
          if (options.failPending) throw new Error("pending RPC failed");
          return options.pending ?? [10n];
        case "getTransaction":
          return {
            txId: 10n,
            releaseTime: RELEASE,
            status: 1,
            params: {
              requester: DATA.agent,
              target: DATA.policy,
              value: 0n,
              gasLimit: 0n,
              operationType: `0x${"11".repeat(32)}` as `0x${string}`,
              executionSelector: "0x7664d7d3" as `0x${string}`,
              executionParams: "0x" as `0x${string}`,
            },
            message: `0x${"00".repeat(32)}` as `0x${string}`,
            resultHash: `0x${"00".repeat(32)}` as `0x${string}`,
            payment: {
              recipient: "0x0000000000000000000000000000000000000000",
              nativeTokenAmount: 0n,
              erc20TokenAddress: "0x0000000000000000000000000000000000000000",
              erc20TokenAmount: 0n,
            },
          };
        default:
          throw new Error(`unexpected read ${args.functionName}`);
      }
    },
    getBlockNumber: async () => {
      if (options.failLogs) throw new Error("log scan RPC failed");
      return 100n;
    },
    getLogs: async () => [],
  } as unknown as Pick<PublicClient, "readContract" | "getLogs" | "getBlockNumber">;
  return { client, reads };
}

function deps(options: MockOptions = {}): GovernedStatusDeps {
  return { publicClient: fakeClient(options).client, now: () => NOW_MS };
}

describe("governed_status (offline)", () => {
  test("returns the rules, addresses, balances, pending release time and demo tx links", async () => {
    const { text, json } = await governedStatusTool(deps());

    expect(json.account).toBe(DATA.account);
    expect(json.owner).toBe(DATA.owner);
    expect(json.agent).toBe(DATA.agent);
    expect(json.broadcaster).toBe(DATA.broadcaster);
    expect(json.policy).toBe(DATA.policy);
    expect(json.errors).toEqual([]);

    const rules = json.rules as string[];
    expect(rules).toEqual([
      "Routine: up to 1 hwETH through a hook Hook Radar has recorded clean → runs at once.",
      "Bigger or unrecorded → held for the owner.",
      "Flagged hooks, token transfers out → rejected on chain.",
    ]);
    expect(text).toContain(rules[0]!);
    expect(text).toContain(rules[2]!);

    const balances = json.balances as Record<string, { tokens: string | null; address: string }>;
    expect(balances.hwETH!.tokens).toBe("10");
    expect(balances.hwUSD!.tokens).toBe("3");
    expect(balances.hwETH!.address).toBe(DATA.tokens.hwETH);

    const pending = json.pending as Array<Record<string, unknown>>;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.txId).toBe("10");
    expect(pending[0]!.statusName).toBe("PENDING");
    expect(pending[0]!.releaseTimeIso).toBe(new Date(Number(RELEASE) * 1000).toISOString());
    expect(pending[0]!.purpose).toBe("swapReviewed 3 hwETH -> hwUSD");
    expect(pending[0]!.released).toBe(false);
    expect(text).toContain("#10 swapReviewed 3 hwETH -> hwUSD");
    expect(text).toContain("still held");

    const transactions = json.transactions as Record<string, { txHash: string; link: string }>;
    expect(transactions.allowed!.txHash).toBe(
      "0xd189cec0dc8db7bee80cb5b312204dec3f78c876f6353d305957c4749a2b4894",
    );
    expect(transactions.held!.txHash).toBe(
      "0x1121465bc8e0f4fc20456906a0eb40cfa17c757bd22181b3f24f3af84a2bf603",
    );
    expect(transactions.rejected!.txHash).toBe(
      "0x841f352aac51e7660ea9562299eaad15923e6e585144a68a17b48c985095ff2e",
    );
    for (const view of [transactions.allowed!, transactions.held!, transactions.rejected!]) {
      expect(view.link).toBe(`https://sepolia.etherscan.io/tx/${view.txHash}`);
      expect(text).toContain(view.link);
    }
  });

  test("a partial result keeps what answered and names every failed read", async () => {
    const { text, json } = await governedStatusTool(
      deps({ failHwUSD: true, failPending: true, failLogs: true }),
    );
    const errors = json.errors as string[];
    expect(errors.some((error) => error.startsWith("hwUSD balance:"))).toBe(true);
    expect(errors.some((error) => error.startsWith("pending requests:"))).toBe(true);
    expect(errors.some((error) => error.startsWith("GovernedSwap log scan:"))).toBe(true);

    const balances = json.balances as Record<string, { tokens: string | null }>;
    expect(balances.hwETH!.tokens).toBe("10");
    expect(balances.hwUSD!.tokens).toBeNull();
    expect(text).toContain("hwUSD unreadable just now");
    expect(text).toContain("Routine: up to 1 hwETH");
    expect(text).toContain("Last allowed: 0xd189cec0");
    expect(text).toContain("Partial: 3 live read(s) failed");
  });

  test("a symbol amount is not needed here: rules fall back to the known cap when routineCap fails", async () => {
    const failing = {
      ...deps(),
      publicClient: {
        ...fakeClient().client,
        readContract: async (args: { functionName: string }) => {
          if (args.functionName === "routineCap") throw new Error("cap RPC failed");
          return fakeClient().client.readContract(args as never);
        },
      } as GovernedStatusDeps["publicClient"],
    };
    const { json } = await governedStatusTool(failing);
    expect(json.routineCap).toBeNull();
    expect((json.rules as string[])[0]).toContain("up to 1 hwETH");
    expect((json.errors as string[]).some((error) => error.startsWith("routineCap:"))).toBe(true);
  });
});
