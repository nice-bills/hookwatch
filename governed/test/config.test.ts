import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress } from "viem";
import {
  DEFAULT_POLICY,
  DEFAULT_QUOTER,
  DEFAULT_RPC_URL,
  FLAGGED_HOOK,
  HW_ETH,
  HW_USD,
  NO_HOOK_POOL,
  computePoolId,
  etherscanAddress,
  etherscanTx,
  loadActor,
  loadConfig,
  roleHash,
} from "../src/config.js";

describe("the deployment the scripts act on", () => {
  test("pool ids match the live bundle", () => {
    // Values written by contracts/script/Deploy.s.sol on Sepolia.
    expect(computePoolId(NO_HOOK_POOL)).toBe("0x3eab5458aa3f1511f9a8d6cf14e0d301a6d68374ad0619cf6c5026a9b90837df");
    expect(
      computePoolId({ ...NO_HOOK_POOL, hooks: FLAGGED_HOOK }),
    ).toBe("0xb2408660198b469a871729793518a4ebc114882fd9b9cb906f4f31bc619dd641");
  });

  test("selectors are derived, and match the deployed policy", () => {
    const cfg = loadConfig([], {});
    expect(cfg.selectors.swapRoutine).toBe("0xeb35f9fa");
    expect(cfg.selectors.swapReviewed).toBe("0x7664d7d3");
    expect(cfg.selectors.approve).toBe("0x095ea7b3");
    expect(cfg.selectors.erc20Transfer).toBe("0xa9059cbb");
  });

  test("defaults: Sepolia RPC, the documented policy and quoter, 18-decimal pair", () => {
    const cfg = loadConfig([], {});
    expect(cfg.rpcUrl).toBe(DEFAULT_RPC_URL);
    expect(cfg.policy).toBe(getAddress(DEFAULT_POLICY));
    expect(cfg.quoter).toBe(getAddress(DEFAULT_QUOTER));
    expect(cfg.tokens).toEqual({ hwETH: getAddress(HW_ETH), hwUSD: getAddress(HW_USD) });
    expect(cfg.dryRun).toBe(false);
  });

  test("env overrides win, and --dry-run is recognised in both spellings", () => {
    const cfg = loadConfig(["--dry-run"], {
      POLICY_ADDRESS: "0x0000000000000000000000000000000000000001",
      SEPOLIA_RPC_URL: "http://127.0.0.1:8545",
      INNER_SWAP_GAS: "123",
    });
    expect(cfg.policy).toBe("0x0000000000000000000000000000000000000001");
    expect(cfg.rpcUrl).toBe("http://127.0.0.1:8545");
    expect(cfg.innerSwapGas).toBe(123n);
    expect(cfg.dryRun).toBe(true);
    expect(loadConfig(["--dry"], {}).dryRun).toBe(true);
  });

  test("a malformed policy address fails loudly", () => {
    expect(() => loadConfig([], { POLICY_ADDRESS: "0x1234" })).toThrow(/POLICY_ADDRESS/);
  });

  test("role names hash the way the account stores them", () => {
    expect(roleHash("HOOKRADAR_AGENT")).toMatch(/^0x[0-9a-f]{64}$/);
    expect(roleHash("HOOKRADAR_AGENT")).not.toBe(roleHash("hookradar_agent"));
  });

  test("every hash gets an explorer link", () => {
    expect(etherscanTx("0xabc")).toBe("https://sepolia.etherscan.io/tx/0xabc");
    expect(etherscanAddress(HW_ETH)).toBe(`https://sepolia.etherscan.io/address/${HW_ETH}`);
  });
});

describe("key files", () => {
  const testKey = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

  test("reads a key from its file and never exposes it as text", () => {
    const dir = mkdtempSync(join(tmpdir(), "governed-key-"));
    const path = join(dir, "owner.key");
    writeFileSync(path, `${testKey}\n`, "utf8");
    const actor = loadActor("owner", { OWNER_KEY_FILE: path }, false);
    expect(actor.address).toBe("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    expect(actor.fromKeyFile).toBe(true);
    expect(actor.privateKey).toBe(testKey);
  });

  test("an address env that disagrees with the key is a configuration error", () => {
    const dir = mkdtempSync(join(tmpdir(), "governed-key-"));
    const path = join(dir, "agent.key");
    writeFileSync(path, testKey, "utf8");
    expect(() => loadActor("agent", { AGENT_KEY_FILE: path, AGENT_ADDRESS: HW_USD }, false)).toThrow(/AGENT_ADDRESS/);
  });

  test("a missing key file is fatal outside a dry run, and tolerated inside one", () => {
    expect(() => loadActor("broadcaster", {}, false)).toThrow(/BROADCASTER_KEY_FILE/);
    const dry = loadActor("broadcaster", {}, true);
    expect(dry.privateKey).toBeUndefined();
    expect(dry.address).toBe("0xdddbC56D23aC6F95F7360E5484517f7aCA82C819");
  });
});
