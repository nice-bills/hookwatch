/**
 * The shared write path: build a meta-transaction, sign it, size it, submit it, and report what
 * the receipt actually says. Every script goes through here so gas, links and inner-status
 * reporting cannot drift between them.
 */
import {
  GuardController,
  MetaTransactionSigner,
  TxAction,
  metaTxDeadlineFor,
  readInnerOutcomes,
  type InnerTxOutcome,
} from "@bloxchain/sdk";
import { ALL_ERROR_ABI } from "@bloxchain/sdk/abi";
import {
  encodeFunctionData,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import { MIN_OUT_BPS, etherscanTx, type Config, type PoolKey } from "./config.js";
import { estimateAndPad } from "./gas.js";
import { v4QuoterAbi } from "./abi.js";
import type { MetaTransaction, MetaTxParams, TransactionResult } from "@bloxchain/sdk";

export type AccountMetaFunction =
  | "requestAndApproveExecution"
  | "approveTimeLockExecutionWithMetaTx"
  | "cancelTimeLockExecutionWithMetaTx"
  | "guardConfigBatchRequestAndApprove"
  | "roleConfigBatchRequestAndApprove";

/** Live quote from the canonical quoter, exactly the call the router makes before swapping. */
export async function quoteAmountOut(
  publicClient: PublicClient,
  quoter: Address,
  key: PoolKey,
  zeroForOne: boolean,
  amountIn: bigint,
): Promise<{ amountOut?: bigint; error?: string }> {
  try {
    const [amountOut] = (await publicClient.readContract({
      address: quoter,
      abi: v4QuoterAbi,
      functionName: "quoteExactInputSingle",
      args: [{ poolKey: key, zeroForOne, exactAmount: amountIn, hookData: "0x" }],
    })) as unknown as readonly [bigint, bigint];
    return { amountOut };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** 99% of the live quote by default: any more and a normal price move reverts the swap. */
export function minOutFromQuote(amountOut: bigint, bps: bigint = MIN_OUT_BPS): bigint {
  return (amountOut * bps) / 10_000n;
}

export function swapCalldata(key: PoolKey, zeroForOne: boolean, amountIn: bigint, minOut: bigint): Hex {
  const data = encodeFunctionData({
    abi: [
      {
        type: "function",
        name: "swap",
        stateMutability: "nonpayable",
        inputs: [
          {
            name: "key",
            type: "tuple",
            components: [
              { name: "currency0", type: "address" },
              { name: "currency1", type: "address" },
              { name: "fee", type: "uint24" },
              { name: "tickSpacing", type: "int24" },
              { name: "hooks", type: "address" },
            ],
          },
          { name: "zeroForOne", type: "bool" },
          { name: "amountIn", type: "uint128" },
          { name: "minOut", type: "uint256" },
        ],
        outputs: [{ name: "", type: "uint256" }],
      },
    ],
    functionName: "swap",
    args: [key, zeroForOne, amountIn, minOut],
  });
  return `0x${data.slice(2 + 8)}` as Hex;
}

export type NewMetaTxInput = {
  cfg: Config;
  publicClient: PublicClient;
  guardController: GuardController;
  account: Address;
  signer: Address;
  signerWallet: WalletClient;
  /** The exact external function that will submit this meta-tx (must equal msg.sig on chain). */
  handlerSelector: Hex;
  action: typeof TxAction.SIGN_META_REQUEST_AND_APPROVE;
  target: Address;
  innerGas: bigint;
  operationType: Hex;
  executionSelector: Hex;
  executionParams: Hex;
};

/**
 * Contract-first meta-transaction: the account generates the params (nonce, chain id, deadline)
 * and the digest; the SDK signs that digest as EIP-712 typed data with the account's own
 * protocol version. Nothing here re-implements the hash.
 */
export async function buildNewMetaTx(input: NewMetaTxInput): Promise<MetaTransaction> {
  const deadline = await metaTxDeadlineFor(input.publicClient, input.cfg.metaTxTtl);
  const metaTxParams: MetaTxParams = await input.guardController.createMetaTxParams(
    input.account,
    input.handlerSelector,
    input.action,
    deadline,
    0n,
    input.signer,
  );
  const unsigned = await input.guardController.generateUnsignedMetaTransactionForNew(
    input.signer,
    input.target,
    0n,
    input.innerGas,
    input.operationType,
    input.executionSelector,
    input.executionParams,
    metaTxParams,
  );
  return signMeta(input.publicClient, input.signerWallet, input.account, input.cfg, unsigned);
}

export type ExistingMetaTxInput = {
  cfg: Config;
  publicClient: PublicClient;
  guardController: GuardController;
  account: Address;
  signer: Address;
  signerWallet: WalletClient;
  txId: bigint;
  handlerSelector: Hex;
  action: typeof TxAction.SIGN_META_APPROVE | typeof TxAction.SIGN_META_CANCEL;
};

/** Approve/cancel of an existing record signs the real txId, so one signature cannot be reused. */
export async function buildExistingMetaTx(input: ExistingMetaTxInput): Promise<MetaTransaction> {
  const deadline = await metaTxDeadlineFor(input.publicClient, input.cfg.metaTxTtl);
  const metaTxParams: MetaTxParams = await input.guardController.createMetaTxParams(
    input.account,
    input.handlerSelector,
    input.action,
    deadline,
    0n,
    input.signer,
  );
  const unsigned = await input.guardController.generateUnsignedMetaTransactionForExisting(input.txId, metaTxParams);
  return signMeta(input.publicClient, input.signerWallet, input.account, input.cfg, unsigned);
}

async function signMeta(
  publicClient: PublicClient,
  signerWallet: WalletClient,
  account: Address,
  cfg: Config,
  unsigned: MetaTransaction,
): Promise<MetaTransaction> {
  const signer = new MetaTransactionSigner(publicClient, signerWallet, account, cfg.chain);
  return signer.signMetaTransactionWithWallet(unsigned);
}

/**
 * Size and send one account call that takes a meta-transaction.
 *
 * Estimate first (Sepolia is ~10x right now), send at 2x, cap at 30M. `simulationMode: 'strict'`
 * stays on: a call that cannot succeed should fail here, not after paying gas — except in
 * `rejected.ts`, which deliberately bypasses this helper.
 */
export async function submitMetaTx(opts: {
  publicClient: PublicClient;
  account: Address;
  fn: AccountMetaFunction;
  metaTx: MetaTransaction;
  from: Address;
  abi: Abi;
  send: (gas: bigint) => Promise<TransactionResult>;
  label: string;
}): Promise<{ result: TransactionResult; gas: bigint }> {
  const gas = await estimateAndPad(opts.publicClient, {
    address: opts.account,
    abi: opts.abi,
    functionName: opts.fn,
    args: [opts.metaTx],
    account: opts.from,
  });
  const result = await opts.send(gas);
  return { result, gas };
}

export type TxReport = {
  receipt: TransactionReceipt;
  outcomes: InnerTxOutcome[];
  failed: InnerTxOutcome[];
};

/** Wait for the receipt, print its link, and report every inner record it produced. */
export async function reportTx(
  publicClient: PublicClient,
  result: TransactionResult,
  label: string,
  opts: { account?: Address; abi?: Abi } = {},
): Promise<TxReport> {
  const receipt = await result.wait();
  const mark = receipt.status === "success" ? "ok" : "REVERTED";
  console.log(`${label.padEnd(22)} ${mark.padEnd(9)} ${etherscanTx(receipt.transactionHash)}`);

  const outcomes = readInnerOutcomes(receipt, {
    address: opts.account,
    abi: opts.abi ?? ALL_ERROR_ABI,
  });
  for (const outcome of outcomes) {
    const line = `  tx#${outcome.txId} ${outcome.statusName} target=${outcome.target}`;
    if (outcome.failure) {
      console.log(`${line}  ${outcome.failure.errorName}: ${outcome.failure.message}`);
      if (outcome.failure.raw) console.log(`  raw revert ${outcome.failure.raw}`);
    } else {
      console.log(line);
    }
  }
  return { receipt, outcomes, failed: outcomes.filter((outcome) => outcome.statusName === "FAILED") };
}
