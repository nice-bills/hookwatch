import { describe, expect, test } from "bun:test";
import {
  META_TX_TYPES,
  GuardController,
  TxAction,
  buildTypedDataMessage,
  decodeRevert,
  type MetaTransaction,
} from "@bloxchain/sdk";
import {
  createWalletClient,
  custom,
  decodeAbiParameters,
  encodeErrorResult,
  hashTypedData,
  recoverAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { loadConfig } from "../src/config.js";
import { buildNewMetaTx, minOutFromQuote, reportTx, submitMetaTx, swapCalldata } from "../src/account.js";
import { policyAbi } from "../src/abi.js";

const cfg = loadConfig([], {});
const AGENT_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const agentAccount = privateKeyToAccount(AGENT_KEY);
const AGENT = agentAccount.address;
const ACCOUNT: Address = "0x1111111111111111111111111111111111111111";
const POLICY: Address = cfg.policy;

/** A wallet whose transport throws: if anything here needed the network, the test would fail. */
function offlineWallet() {
  return createWalletClient({
    account: agentAccount,
    chain: sepolia,
    transport: custom({
      request: async () => {
        throw new Error("unit test: no network");
      },
    }),
  });
}

function fakePublicClient(overrides: Record<string, unknown> = {}): PublicClient {
  return {
    getBlock: async () => ({ timestamp: BigInt(Math.floor(Date.now() / 1000)) }),
    getChainId: async () => cfg.chainId,
    readContract: async () => "1.1.0",
    estimateContractGas: async () => 100_000n,
    ...overrides,
  } as unknown as PublicClient;
}

/**
 * Stand-in for the account's two view helpers. It returns the same shape the contract returns,
 * with the digest computed exactly as the account computes it (the test then signs it for real).
 */
function fakeGuardController(seen: { calls: Record<string, unknown[]> }): GuardController {
  return {
    createMetaTxParams: async (...args: unknown[]) => {
      seen.calls.createMetaTxParams = args;
      const [handlerContract, handlerSelector, action, deadline, maxGasPrice, signer] = args as [
        Address,
        Hex,
        TxAction,
        bigint,
        bigint,
        Address,
      ];
      return {
        chainId: BigInt(cfg.chainId),
        nonce: 7n,
        handlerContract,
        handlerSelector,
        action,
        deadline,
        maxGasPrice,
        signer,
      };
    },
    generateUnsignedMetaTransactionForNew: async (...args: unknown[]) => {
      seen.calls.generateUnsignedMetaTransactionForNew = args;
      const [requester, target, value, gasLimit, operationType, executionSelector, executionParams, params] = args as [
        Address,
        Address,
        bigint,
        bigint,
        Hex,
        Hex,
        Hex,
        MetaTransaction["params"],
      ];
      const unsigned: MetaTransaction = {
        txRecord: {
          txId: 0n,
          releaseTime: 0n,
          status: 0,
          params: { requester, target, value, gasLimit, operationType, executionSelector, executionParams },
          message: "0x",
          resultHash: "0x",
          payment: { recipient: "0x0000000000000000000000000000000000000000", nativeTokenAmount: 0n, erc20TokenAddress: "0x0000000000000000000000000000000000000000", erc20TokenAmount: 0n },
        },
        params,
        message: "0x",
        signature: "0x",
        data: "0x",
      };
      unsigned.message = hashTypedData({
        domain: { name: "Bloxchain", version: "1.1.0", chainId: BigInt(cfg.chainId), verifyingContract: ACCOUNT },
        types: META_TX_TYPES,
        primaryType: "MetaTransaction",
        message: buildTypedDataMessage(unsigned) as never,
      });
      return unsigned;
    },
  } as unknown as GuardController;
}

describe("swap calldata", () => {
  test("encodes the PoolKey tuple in v4 order and nothing else", () => {
    const args = swapCalldata(cfg.pools.noHook, true, 100n, 99n);
    // The account prepends the selector. A struct is encoded inline, so the flat component list
    // is exactly the eight words Solidity sees for swapRoutine(key, bool, uint128, uint256).
    expect(args.length).toBe(2 + 8 * 64);
    const [currency0, currency1, fee, tickSpacing, hooks, zeroForOne, amountIn, minOut] = decodeAbiParameters(
      [
        { type: "address" },
        { type: "address" },
        { type: "uint24" },
        { type: "int24" },
        { type: "address" },
        { type: "bool" },
        { type: "uint128" },
        { type: "uint256" },
      ],
      args,
    ) as [Address, Address, number, number, Address, boolean, bigint, bigint];
    expect(currency0).toBe(cfg.tokens.hwETH);
    expect(currency1).toBe(cfg.tokens.hwUSD);
    expect(fee).toBe(3000);
    expect(tickSpacing).toBe(60);
    expect(hooks).toBe("0x0000000000000000000000000000000000000000");
    expect(zeroForOne).toBe(true);
    expect(amountIn).toBe(100n);
    expect(minOut).toBe(99n);
  });

  test("minOut is 99% of the quote", () => {
    expect(minOutFromQuote(1_000_000n)).toBe(990_000n);
    expect(minOutFromQuote(0n)).toBe(0n);
  });
});

describe("meta-transaction building", () => {
  test("the contract supplies params, the agent signs the account's own digest", async () => {
    const seen = { calls: {} as Record<string, unknown[]> };
    const metaTx = await buildNewMetaTx({
      cfg,
      publicClient: fakePublicClient(),
      guardController: fakeGuardController(seen),
      account: ACCOUNT,
      signer: AGENT,
      signerWallet: offlineWallet(),
      handlerSelector: "0x12345678",
      action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
      target: POLICY,
      innerGas: 6_000_000n,
      operationType: cfg.operationTypes.swapRoutine,
      executionSelector: cfg.selectors.swapRoutine,
      executionParams: "0xdead",
    });

    expect(seen.calls.createMetaTxParams?.slice(0, 2)).toEqual([ACCOUNT, "0x12345678"]);
    expect(seen.calls.createMetaTxParams?.[2]).toBe(TxAction.SIGN_META_REQUEST_AND_APPROVE);
    expect(seen.calls.createMetaTxParams?.[5]).toBe(AGENT);
    expect(metaTx.params.nonce).toBe(7n);
    expect(metaTx.txRecord.params.target).toBe(POLICY);
    expect(metaTx.txRecord.params.executionSelector).toBe(cfg.selectors.swapRoutine);
    expect(metaTx.txRecord.params.executionParams).toBe("0xdead");
    expect(metaTx.txRecord.params.gasLimit).toBe(6_000_000n);
    expect(metaTx.signature.length).toBe(2 + 65 * 2);
    // The signature is over the digest, recoverable as the agent: this is what ecrecover does on chain.
    expect((await recoverAddress({ hash: metaTx.message, signature: metaTx.signature })).toLowerCase()).toBe(AGENT.toLowerCase());
  });

  test("the deadline is a duration plus chain drift, so a quiet chain cannot mint an expired digest", async () => {
    const stale = fakePublicClient({
      // A block timestamp two minutes behind wall clock, as a mine-on-demand chain gives.
      getBlock: async () => ({ timestamp: BigInt(Math.floor(Date.now() / 1000) - 120) }),
    });
    const seen = { calls: {} as Record<string, unknown[]> };
    await buildNewMetaTx({
      cfg,
      publicClient: stale,
      guardController: fakeGuardController(seen),
      account: ACCOUNT,
      signer: AGENT,
      signerWallet: offlineWallet(),
      handlerSelector: "0x12345678",
      action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
      target: POLICY,
      innerGas: 1n,
      operationType: cfg.operationTypes.swapRoutine,
      executionSelector: cfg.selectors.swapRoutine,
      executionParams: "0x",
    });
    const deadline = seen.calls.createMetaTxParams?.[3] as bigint;
    expect(deadline).toBeGreaterThan(cfg.metaTxTtl);
    expect(deadline).toBeLessThan(cfg.metaTxTtl + 300n);
  });
});

describe("submission sizing", () => {
  test("estimates once and sends at twice the estimate, from the broadcaster", async () => {
    const seen = { gas: 0n, from: "" };
    const metaTx = { txRecord: { txId: 0n } } as unknown as MetaTransaction;
    const { gas } = await submitMetaTx({
      publicClient: fakePublicClient({ estimateContractGas: async () => 207_000n }),
      account: ACCOUNT,
      fn: "requestAndApproveExecution",
      metaTx,
      from: "0xdddbC56D23aC6F95F7360E5484517f7aCA82C819",
      abi: [],
      label: "test",
      send: async (limit) => {
        seen.gas = limit;
        seen.from = "0xdddbC56D23aC6F95F7360E5484517f7aCA82C819";
        return { hash: "0x00", wait: async () => ({}) as never };
      },
    });
    expect(gas).toBe(414_000n);
    expect(seen.gas).toBe(414_000n);
    expect(seen.from.toLowerCase()).toBe("0xdddbc56d23ac6f95f7360e5484517f7aca82c819");
  });

  test("an estimate above the ceiling is clamped to 30M", async () => {
    const { gas } = await submitMetaTx({
      publicClient: fakePublicClient({ estimateContractGas: async () => 25_000_000n }),
      account: ACCOUNT,
      fn: "requestAndApproveExecution",
      metaTx: {} as MetaTransaction,
      from: "0xdddbC56D23aC6F95F7360E5484517f7aCA82C819",
      abi: [],
      label: "test",
      send: async () => ({ hash: "0x00", wait: async () => ({}) as never }),
    });
    expect(gas).toBe(30_000_000n);
  });
});

describe("reading a receipt", () => {
  test("a plain receipt reports no terminal records", async () => {
    const report = await reportTx(
      fakePublicClient(),
      { hash: "0xabc", wait: async () => ({ status: "success", transactionHash: "0xabc", logs: [] }) as never },
      "no-op",
      { account: ACCOUNT },
    );
    expect(report.outcomes).toEqual([]);
    expect(report.failed).toEqual([]);
  });
});

describe("policy revert decoding", () => {
  test("the three errors rejected.ts must name decode with their arguments", () => {
    const overCap = decodeRevert(
      encodeErrorResult({ abi: policyAbi, errorName: "OverRoutineCap", args: [3_000_000_000_000_000_000n, 1_000_000_000_000_000_000n] }),
      policyAbi,
    );
    expect(overCap?.errorName).toBe("OverRoutineCap");
    expect(overCap?.args).toEqual({ amountIn: 3_000_000_000_000_000_000n, cap: 1_000_000_000_000_000_000n });

    const flagged = decodeRevert(
      encodeErrorResult({ abi: policyAbi, errorName: "HookFlagged", args: ["0x191339C561F3cd9e05e71C235859467F3d544044"] }),
      policyAbi,
    );
    expect(flagged?.errorName).toBe("HookFlagged");
    expect(flagged?.args.hook).toBe("0x191339C561F3cd9e05e71C235859467F3d544044");

    const unsafe = decodeRevert(
      encodeErrorResult({ abi: policyAbi, errorName: "HookNotKnownSafe", args: ["0x191339C561F3cd9e05e71C235859467F3d544044"] }),
      policyAbi,
    );
    expect(unsafe?.errorName).toBe("HookNotKnownSafe");
  });
});
