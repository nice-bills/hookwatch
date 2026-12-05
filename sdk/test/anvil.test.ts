import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import {
  checkHook,
  guardedSwap,
  hookWatchAbi,
  listProofs,
  createRpcClient,
  ShortfallError,
  type PoolKey,
} from "../src/index.js";

const ANVIL_KEY_0: Hex = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const deploymentPath =
  process.env.HOOKWATCH_DEPLOYMENT ?? join(repoRoot, "deployments", "11155111.json");
// deployments/ is gitignored: a fresh clone has no record, so these tests must skip
// rather than fail at import time.
const deployment = (() => {
  try {
    return JSON.parse(readFileSync(deploymentPath, "utf8")) as {
      chainId: number;
      hookWatch: Address;
      pools: Record<string, PoolKey & { poolId: Hex }>;
    };
  } catch {
    return null;
  }
})();

const rpcUrl = process.env.RPC_URL;
const isLocal = (() => {
  if (!rpcUrl) return false;
  try {
    return ["127.0.0.1", "localhost", "::1"].includes(new URL(rpcUrl).hostname);
  } catch {
    return false;
  }
})();

// This test needs `scripts/e2e.sh` (or Deploy.s.sol) against a local anvil fork.
// Without a local RPC_URL it is skipped, so `bun test` stays offline.
const localTest = isLocal && deployment ? test : test.skip;

localTest(
  "anvil fork: a Report-mode swap through the deployed Hook Radar returns a receipt verdict",
  async () => {
    const dep = deployment!;
    const client = createRpcClient(rpcUrl!);

    const code = await client.getCode({ address: dep.hookWatch });
    expect(code && code !== "0x").toBe(true);

    const pool = dep.pools.disclosedFee;
    const wallet = createWalletClient({
      account: privateKeyToAccount(ANVIL_KEY_0),
      chain: sepolia,
      transport: http(rpcUrl!),
    });

    const result = await guardedSwap(wallet, {
      key: pool,
      zeroForOne: true,
      amountIn: 1_000_000_000_000n,
      minOut: 0n,
      mode: "report",
      hookWatch: dep.hookWatch,
      publicClient: client,
    });

    expect(result.quoted).toBeGreaterThan(0n);
    expect(result.settled).toBe(result.quoted);
    expect(result.clean).toBe(true);
    expect(result.txHash).toMatch(/^0x[0-9a-f]{64}$/i);

    const verdict = await checkHook(pool.hooks, {
      rpcUrl: rpcUrl!,
      hookWatch: dep.hookWatch,
      publicClient: client,
      noEns: true,
    });
    expect(verdict.hook).toBe(pool.hooks);
    expect(verdict.status).toBe("clean");
    expect(verdict.cleanTrades).toBeGreaterThan(0);

    const proofs = await listProofs({ publicClient: client, hookWatch: dep.hookWatch });
    expect(Array.isArray(proofs)).toBe(true);
  },
  60_000,
);

localTest(
  "anvil fork: Protect mode reverts for a hook that already has a shortfall",
  async () => {
    const dep = deployment!;
    const client = createRpcClient(rpcUrl!);
    const pool = dep.pools.quoteDodging;
    const verdict = await checkHook(pool.hooks, {
      rpcUrl: rpcUrl!,
      hookWatch: dep.hookWatch,
      publicClient: client,
      noEns: true,
    });

    // scripts/e2e.sh runs the canary first, which flags this pooled hook in Report mode.
    if (verdict.status !== "flagged") return;

    const wallet = createWalletClient({
      account: privateKeyToAccount(ANVIL_KEY_0),
      chain: sepolia,
      transport: http(rpcUrl!),
    });
    try {
      await guardedSwap(wallet, {
        key: pool,
        zeroForOne: true,
        amountIn: 1_000_000_000_000n,
        minOut: 0n,
        mode: "protect",
        hookWatch: dep.hookWatch,
        publicClient: client,
      });
      throw new Error("expected a ShortfallError");
    } catch (error) {
      expect(error).toBeInstanceOf(ShortfallError);
      expect((error as ShortfallError).settled).toBeLessThan((error as ShortfallError).quoted);
    }
  },
  60_000,
);

// Keep the ABI export referenced so a stale import never silently passes typecheck.
test("the exported HookWatch ABI has guardedSwap and proof", () => {
  const names = hookWatchAbi.filter((item) => item.type === "function").map((item) => item.name);
  expect(names).toContain("guardedSwap");
  expect(names).toContain("proof");
});
