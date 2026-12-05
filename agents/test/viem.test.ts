import { describe, expect, test } from "bun:test";
import { createViemChain } from "../src/viemChain";

describe("viem client safety", () => {
  test("refuses a non-local RPC before any network call", async () => {
    await expect(
      createViemChain({
        rpcUrl: "https://ethereum-sepolia-rpc.publicnode.com",
        hookWatch: "0x2000000000000000000000000000000000000001",
        quoter: "0x68aFa8b853cAa7a2D40B0F6AEE5C4DbC147C8244",
        chainId: 11155111,
      }),
    ).rejects.toThrow(/Refusing non-local RPC/);
  });

  test("refuses a malformed URL", async () => {
    await expect(
      createViemChain({
        rpcUrl: "not-a-url",
        hookWatch: "0x2000000000000000000000000000000000000001",
        quoter: "0x68aFa8b853cAa7a2D40B0F6AEE5C4DbC147C8244",
        chainId: 11155111,
      }),
    ).rejects.toThrow();
  });
});
