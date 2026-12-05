import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertChainAllowed,
  createViemChain,
  readPrivateKeyFile,
} from "../src/viemChain";
import { sepoliaTxLink } from "../src/util";

const HOOKWATCH = "0x2000000000000000000000000000000000000001";
const QUOTER = "0x68aFa8b853cAa7a2D40B0F6AEE5C4DbC147C8244";
const ANVIL_KEY_0 = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

describe("viem client safety", () => {
  test("refuses a non-local RPC before any network call", async () => {
    await expect(
      createViemChain({
        rpcUrl: "https://ethereum-sepolia-rpc.publicnode.com",
        hookWatch: HOOKWATCH,
        quoter: QUOTER,
        chainId: 11155111,
      }),
    ).rejects.toThrow(/Refusing non-local RPC/);
  });

  test("refuses a malformed URL", async () => {
    await expect(
      createViemChain({
        rpcUrl: "not-a-url",
        hookWatch: HOOKWATCH,
        quoter: QUOTER,
        chainId: 11155111,
      }),
    ).rejects.toThrow();
  });

  test("chainId 1 is refused in every mode", () => {
    expect(() => assertChainAllowed(1, { live: true, expectedChainId: 11155111 })).toThrow(
      /mainnet/,
    );
    expect(() => assertChainAllowed(1, { live: false, expectedChainId: 1 })).toThrow(/mainnet/);
  });

  test("live mode accepts Sepolia only", () => {
    expect(() =>
      assertChainAllowed(8453, { live: true, expectedChainId: 11155111 }),
    ).toThrow(/only runs on Sepolia/);
    expect(() =>
      assertChainAllowed(11155111, { live: true, expectedChainId: 11155111 }),
    ).not.toThrow();
    expect(() =>
      assertChainAllowed(11155111, { live: true, expectedChainId: 1 }),
    ).toThrow(/requires a Sepolia deployment/);
  });

  test("live mode requires HOOKWATCH_KEY_FILE before touching the network", async () => {
    await expect(
      createViemChain({
        rpcUrl: "http://127.0.0.1:1",
        hookWatch: HOOKWATCH,
        quoter: QUOTER,
        chainId: 11155111,
        live: true,
      }),
    ).rejects.toThrow(/HOOKWATCH_KEY_FILE/);
  });

  test("live mode requires a Sepolia deployment before touching the network", async () => {
    await expect(
      createViemChain({
        rpcUrl: "http://127.0.0.1:1",
        hookWatch: HOOKWATCH,
        quoter: QUOTER,
        chainId: 1,
        live: true,
        privateKeyFile: "/nonexistent",
      }),
    ).rejects.toThrow(/Sepolia deployment/);
  });

  test("reads a key from a file and never includes it in an error", () => {
    const dir = mkdtempSync(join(tmpdir(), "hookwatch-key-"));
    try {
      const good = join(dir, "good.key");
      writeFileSync(good, `${ANVIL_KEY_0}\n`);
      expect(readPrivateKeyFile(good)).toBe(ANVIL_KEY_0);

      const bad = join(dir, "bad.key");
      writeFileSync(bad, "not-a-key");
      let message = "";
      try {
        readPrivateKeyFile(bad);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("not a 32-byte hex private key");
      expect(message).not.toContain("not-a-key");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("builds the Sepolia explorer link", () => {
    expect(sepoliaTxLink("0xabc")).toBe("https://sepolia.etherscan.io/tx/0xabc");
  });
});
