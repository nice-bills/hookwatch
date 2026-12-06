/**
 * `bun run approve <txId>` and `bun run cancel <txId>`: the owner's two decisions on a held
 * request.
 *
 * Both go through the *meta* path: the owner signs, the broadcaster submits. That path does not
 * check `releaseTime` — by design, per Bloxchain — which is what lets a human approve a reviewed
 * swap before the one-day delay. The direct path (`approveTimeLockExecution`) does enforce it,
 * and the owner holds that grant too if a wait is ever wanted.
 */
import {
  GUARD_CONTROLLER_FUNCTION_SELECTORS,
  GuardController,
  TxAction,
  explainError,
} from "@bloxchain/sdk";
import { basicAccountAbi } from "@bloxchain/sdk/abi";
import type { Address, Hex } from "viem";
import { etherscanAddress, etherscanTx, loadActor, loadConfig } from "./config.js";
import { createClients, walletFor } from "./clients.js";
import { buildExistingMetaTx, reportTx, submitMetaTx } from "./account.js";
import { padGas } from "./gas.js";
import { policyAbi } from "./abi.js";
import { appendTx, readRecord, resolveHeldRequest, writeRecord } from "./record.js";

export type TimelockKind = "approve" | "cancel";

const COPY: Record<
  TimelockKind,
  {
    verb: string;
    action: typeof TxAction.SIGN_META_APPROVE | typeof TxAction.SIGN_META_CANCEL;
    selector: Hex;
    fn: "approveTimeLockExecutionWithMetaTx" | "cancelTimeLockExecutionWithMetaTx";
    directFn: "approveTimeLockExecution" | "cancelTimeLockExecution";
  }
> = {
  approve: {
    verb: "approve",
    action: TxAction.SIGN_META_APPROVE,
    selector: GUARD_CONTROLLER_FUNCTION_SELECTORS.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR,
    fn: "approveTimeLockExecutionWithMetaTx",
    directFn: "approveTimeLockExecution",
  },
  cancel: {
    verb: "cancel",
    action: TxAction.SIGN_META_CANCEL,
    selector: GUARD_CONTROLLER_FUNCTION_SELECTORS.CANCEL_TIMELOCK_EXECUTION_META_SELECTOR,
    fn: "cancelTimeLockExecutionWithMetaTx",
    directFn: "cancelTimeLockExecution",
  },
};

export function parseTxId(argv: string[]): bigint {
  const raw = argv.find((arg) => /^\d+$/.test(arg));
  if (!raw) throw new Error("usage: bun run approve <txId> | bun run cancel <txId>  (txId comes from `bun run held`)");
  return BigInt(raw);
}

export async function runTimelock(kind: TimelockKind, argv: string[] = process.argv.slice(2)): Promise<void> {
  const cfg = loadConfig(argv);
  const txId = parseTxId(argv);
  const copy = COPY[kind];
  const owner = loadActor("owner", process.env, cfg.dryRun);
  const broadcaster = loadActor("broadcaster", process.env, cfg.dryRun);

  const record = readRecord(cfg.recordFile);
  const account = (process.env.ACCOUNT_ADDRESS as Address | undefined) ?? record?.account;
  if (!account) throw new Error("no account: run `bun run setup` first, or set ACCOUNT_ADDRESS");
  const direct = argv.includes("--direct");

  const clients = createClients(cfg);

  console.log(`${copy.verb} txId ${txId}${direct ? " (direct, after the delay)" : " (meta, early)"}`);
  console.log(`  account     ${account}  ${etherscanAddress(account)}`);
  console.log(`  owner       ${owner.address} (${direct ? "sends it" : `signs the ${copy.verb}`})`);
  if (!direct) console.log(`  broadcaster ${broadcaster.address} (submits)`);
  console.log(`  handler     ${direct ? copy.directFn : copy.fn}`);

  if (cfg.dryRun) {
    if (direct) {
      console.log(`\ndry run: the owner would call ${copy.directFn}(${txId}) directly`);
      console.log("  this path enforces releaseTime: before it, the account reverts BeforeReleaseTime");
      return;
    }
    console.log(`\ndry run: the owner would sign a meta-transaction for txId ${txId} with ${copy.verb === "approve" ? "SIGN_META_APPROVE" : "SIGN_META_CANCEL"}`);
    console.log(`  handler selector ${copy.selector}`);
    console.log(`  the broadcaster would submit it through ${copy.fn}`);
    if (kind === "approve") console.log("  no release-time check on this path: the swap executes immediately when it is submitted");
    return;
  }

  if (!owner.privateKey) throw new Error("owner key file is required");
  if (!direct && !broadcaster.privateKey) throw new Error("broadcaster key file is required for the meta path");
  const ownerWallet = walletFor(owner.privateKey, cfg);
  const broadcasterWallet = broadcaster.privateKey ? walletFor(broadcaster.privateKey, cfg) : undefined;

  const pending = await clients.publicClient.readContract({
    address: account,
    abi: basicAccountAbi,
    functionName: "getTransaction",
    args: [txId],
    account: owner.address,
  });
  const status = Number((pending as { status: number }).status);
  if (status !== 1) throw new Error(`txId ${txId} is not PENDING (status ${status}); nothing to ${copy.verb}`);

  if (direct) {
    const gas = padGas(
      await clients.publicClient.estimateContractGas({
        address: account,
        abi: basicAccountAbi,
        functionName: copy.directFn,
        args: [txId],
        account: owner.address,
      }),
    );
    const hash = await ownerWallet.writeContract({
      account: ownerWallet.account!,
      chain: cfg.chain,
      address: account,
      abi: basicAccountAbi,
      functionName: copy.directFn,
      args: [txId],
      gas,
    });
    const receipt = await clients.publicClient.waitForTransactionReceipt({ hash });
    console.log(`\n${copy.verb}                ${receipt.status === "success" ? "ok       " : "REVERTED "} ${etherscanTx(hash)}`);
    if (receipt.status !== "success") throw new Error(`the direct ${copy.verb} reverted: before releaseTime the account refuses it (BeforeReleaseTime)`);
    if (record) {
      appendTx(record, kind === "approve" ? "approveHeld" : "cancelHeld", hash);
      resolveHeldRequest(record, txId.toString(), kind === "approve" ? "approved" : "cancelled");
      writeRecord(cfg.recordFile, record);
    }
    console.log(`${copy.verb}: ${etherscanTx(hash)}`);
    return;
  }

  const metaTx = await buildExistingMetaTx({
    cfg,
    publicClient: clients.publicClient,
    guardController: new GuardController(clients.publicClient, ownerWallet, account, cfg.chain),
    account,
    signer: owner.address,
    signerWallet: ownerWallet,
    txId,
    handlerSelector: copy.selector,
    action: copy.action,
  });

  if (!broadcasterWallet) throw new Error("broadcaster key file is required for the meta path");
  const asBroadcaster = new GuardController(clients.publicClient, broadcasterWallet, account, cfg.chain);
  const { result } = await submitMetaTx({
    publicClient: clients.publicClient,
    account,
    fn: copy.fn,
    metaTx,
    from: broadcaster.address,
    abi: basicAccountAbi,
    label: copy.verb,
    send: (gas) => asBroadcaster[copy.fn](metaTx, { from: broadcaster.address, gas }),
  });

  const report = await reportTx(clients.publicClient, result, copy.verb, { account, abi: policyAbi });
  if (record) {
    appendTx(record, kind === "approve" ? "approveHeld" : "cancelHeld", report.receipt.transactionHash);
    if (kind === "approve") record.swapsFromBlock ??= report.receipt.blockNumber.toString();
    resolveHeldRequest(record, txId.toString(), kind === "approve" ? "approved" : "cancelled");
    writeRecord(cfg.recordFile, record);
  }
  console.log(`\n${copy.verb}: ${etherscanTx(report.receipt.transactionHash)}`);
  if (kind === "approve" && report.failed.length > 0) {
    const failure = report.failed[0]?.failure;
    throw new Error(`approved, but the swap itself failed: ${failure?.errorName ?? "unknown"} ${failure?.message ?? ""}`);
  }
}

export function scriptMain(kind: TimelockKind): void {
  void runTimelock(kind).catch((error: unknown) => {
    console.error(`\n${kind} failed: ${explainError(error).message}`);
    if (process.env.DEBUG) console.error(error);
    process.exitCode = 1;
  });
}
