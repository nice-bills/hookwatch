/**
 * `bun run rejected`: three attempts the account or the policy refuses, each with a receipt.
 *
 * 1. **No permission.** The agent calls `executeWithTimeLock` for `transfer(attacker, 1 hwETH)`
 *    on hwETH. It holds no grant on that selector, so the account reverts `NoPermission(agent)`.
 *    This one is sent with a fixed 3M gas limit and no simulation on purpose: the point is a
 *    mined, reverted transaction, not an estimate that refuses before anything is sent.
 * 2. **Flagged hook.** A correctly signed, correctly broadcast routine swap on the planted
 *    18%-shortfall pool. The account accepts it; the policy reverts `HookFlagged(hook)` and the
 *    account records the inner call as FAILED.
 * 3. **Over the cap.** A routine swap of 3 hwETH against a 1 hwETH cap. Same shape: the policy
 *    reverts `OverRoutineCap(amountIn, cap)` inside a mined, otherwise successful transaction.
 *
 * Rejections 2 and 3 have to go through the real meta path — a signer without permission would
 * hide the policy's own rule behind the account's `SignerNotAuthorized`.
 */
import {
  GUARD_CONTROLLER_FUNCTION_SELECTORS,
  GuardController,
  TxAction,
  decodeRevert,
  explainError,
  extractRevertData,
} from "@bloxchain/sdk";
import { basicAccountAbi, erc20Abi } from "@bloxchain/sdk/abi";
import { encodeFunctionData, formatUnits, type Address, type Hex, type PublicClient } from "viem";
import {
  ATTACKER_TRANSFER,
  DEMO_REVERT_GAS,
  FLAGGED_HOOK,
  REVIEWED_AMOUNT_IN,
  ROUTINE_AMOUNT_IN,
  TOKEN_DECIMALS,
  etherscanAddress,
  etherscanTx,
  loadActor,
  loadConfig,
  type PoolKey,
} from "./config.js";
import { createClients, walletFor } from "./clients.js";
import { buildNewMetaTx, reportTx, swapCalldata, submitMetaTx } from "./account.js";
import { policyAbi } from "./abi.js";
import { appendTx, readRecord, writeRecord } from "./record.js";

const ATTACKER: Address = "0x000000000000000000000000000000000000dEaD";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const agent = loadActor("agent", process.env, cfg.dryRun);
  const broadcaster = loadActor("broadcaster", process.env, cfg.dryRun);

  const record = readRecord(cfg.recordFile);
  const account = (process.env.ACCOUNT_ADDRESS as Address | undefined) ?? record?.account;
  if (!account) throw new Error("no account: run `bun run setup` first, or set ACCOUNT_ADDRESS");

  console.log("three rejected attempts");
  console.log(`  account     ${account}  ${etherscanAddress(account)}`);
  console.log(`  agent       ${agent.address}`);

  if (cfg.dryRun) {
    console.log("\n1. no permission: executeWithTimeLock(hwETH, 0, transfer 0xa9059cbb, transfer(attacker, 1 hwETH), 100000, ERC20_TRANSFER)");
    console.log(`   sent directly by the agent with a fixed ${DEMO_REVERT_GAS} gas limit, so the revert is mined`);
    console.log(`2. flagged hook: swapRoutine on hook ${FLAGGED_HOOK}, ${formatUnits(ROUTINE_AMOUNT_IN, TOKEN_DECIMALS)} hwETH`);
    console.log("   the agent signs; the broadcaster submits; the policy would revert HookFlagged");
    console.log(`3. over the cap: swapRoutine of ${formatUnits(REVIEWED_AMOUNT_IN, TOKEN_DECIMALS)} hwETH against a 1 hwETH cap`);
    console.log("   the agent signs; the broadcaster submits; the policy would revert OverRoutineCap");
    return;
  }

  if (!agent.privateKey || !broadcaster.privateKey) throw new Error("agent and broadcaster key files are required");
  const clients = createClients(cfg);
  const agentWallet = walletFor(agent.privateKey, cfg);
  const broadcasterWallet = walletFor(broadcaster.privateKey, cfg);

  // ---- 1. a mined revert: the agent has no permission and the token is not whitelisted ----
  const transferData = encodeFunctionData({
    abi: erc20Abi,
    functionName: "transfer",
    args: [ATTACKER, ATTACKER_TRANSFER],
  });
  const transferParams = `0x${transferData.slice(2 + 8)}` as Hex;
  const transferArgs = [cfg.tokens.hwETH, 0n, cfg.selectors.erc20Transfer, transferParams, 100_000n, cfg.operationTypes.erc20Transfer] as const;

  console.log(`\n1. no permission: transfer(${ATTACKER}, ${formatUnits(ATTACKER_TRANSFER, TOKEN_DECIMALS)} hwETH) through the account`);
  const hash = await agentWallet.writeContract({
    account: agentWallet.account!,
    chain: cfg.chain,
    address: account,
    abi: basicAccountAbi,
    functionName: "executeWithTimeLock",
    args: transferArgs,
    gas: DEMO_REVERT_GAS,
  });
  const receipt = await clients.publicClient.waitForTransactionReceipt({ hash });
  console.log(`   ${receipt.status === "success" ? "unexpectedly allowed" : "REVERTED (mined)"}  ${etherscanTx(hash)}`);
  if (receipt.status === "success") throw new Error("the unauthorised transfer was allowed — wiring is wrong");
  const reason = await revertReason(clients.publicClient, {
    account: agent.address,
    to: account,
    data: encodeFunctionData({ abi: basicAccountAbi, functionName: "executeWithTimeLock", args: transferArgs }),
    blockNumber: receipt.blockNumber - 1n,
  });
  console.log(`   reason      ${reason}`);

  // ---- 2. flagged hook: signed and broadcast correctly, refused by the policy ----
  console.log(`\n2. flagged hook: swapRoutine on ${FLAGGED_HOOK}, ${formatUnits(ROUTINE_AMOUNT_IN, TOKEN_DECIMALS)} hwETH`);
  const flagged = await attemptRoutine({ cfg, clients, account, agent, broadcaster, agentWallet, broadcasterWallet, key: cfg.pools.flaggedHook, amountIn: ROUTINE_AMOUNT_IN, expect: "HookFlagged" });

  // ---- 3. over the cap: the same call, three times the cap ----
  console.log(`\n3. over the cap: swapRoutine of ${formatUnits(REVIEWED_AMOUNT_IN, TOKEN_DECIMALS)} hwETH (cap 1 hwETH)`);
  const overCap = await attemptRoutine({ cfg, clients, account, agent, broadcaster, agentWallet, broadcasterWallet, key: cfg.pools.noHook, amountIn: REVIEWED_AMOUNT_IN, expect: "OverRoutineCap" });

  if (record) {
    appendTx(record, "rejections", hash);
    appendTx(record, "rejections", flagged);
    appendTx(record, "rejections", overCap);
    writeRecord(cfg.recordFile, record);
  }
  console.log("\nthree rejections recorded: one mined revert, two FAILED inner records, all refused on chain");
}

async function attemptRoutine(input: {
  cfg: ReturnType<typeof loadConfig>;
  clients: ReturnType<typeof createClients>;
  account: Address;
  agent: ReturnType<typeof loadActor>;
  broadcaster: ReturnType<typeof loadActor>;
  agentWallet: ReturnType<typeof walletFor>;
  broadcasterWallet: ReturnType<typeof walletFor>;
  key: PoolKey;
  amountIn: bigint;
  expect: "HookFlagged" | "OverRoutineCap";
}): Promise<Hex> {
  const params = swapCalldata(input.key, true, input.amountIn, 0n);
  const agentView = new GuardController(input.clients.publicClient, input.agentWallet, input.account, input.cfg.chain);
  const metaTx = await buildNewMetaTx({
    cfg: input.cfg,
    publicClient: input.clients.publicClient,
    guardController: agentView,
    account: input.account,
    signer: input.agent.address,
    signerWallet: input.agentWallet,
    handlerSelector: GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR,
    action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
    target: input.cfg.policy,
    innerGas: input.cfg.innerSwapGas,
    operationType: input.cfg.operationTypes.swapRoutine,
    executionSelector: input.cfg.selectors.swapRoutine,
    executionParams: params,
  });
  const asBroadcaster = new GuardController(input.clients.publicClient, input.broadcasterWallet, input.account, input.cfg.chain);
  const { result } = await submitMetaTx({
    publicClient: input.clients.publicClient,
    account: input.account,
    fn: "requestAndApproveExecution",
    metaTx,
    from: input.broadcaster.address,
    abi: basicAccountAbi,
    label: `reject ${input.expect}`,
    send: (gas) => asBroadcaster.requestAndApproveExecution(metaTx, { from: input.broadcaster.address, gas }),
  });
  const report = await reportTx(input.clients.publicClient, result, `reject ${input.expect}`, {
    account: input.account,
    abi: policyAbi,
  });
  const failed = report.failed[0];
  if (!failed) throw new Error(`expected the policy to revert ${input.expect}, but the call produced no FAILED record`);
  if (!failed.failure) {
    console.log(`   reason      FAILED with an undecoded revert: ${failed.result ?? "no returndata"}`);
    return report.receipt.transactionHash;
  }
  if (failed.failure.errorName !== input.expect) {
    throw new Error(`expected ${input.expect}, got ${failed.failure.errorName}: ${failed.failure.message}`);
  }
  console.log(`   reason      ${failed.failure.errorName}: ${failed.failure.message}`);
  return report.receipt.transactionHash;
}

/**
 * A mined revert carries no revert bytes in its receipt, so replay the exact call against the
 * state just before that block and decode what the node returns.
 */
async function revertReason(publicClient: PublicClient, call: Parameters<PublicClient["call"]>[0]): Promise<string> {
  try {
    await publicClient.call(call);
    return "no revert on replay (state moved since the transaction)";
  } catch (error) {
    const data = extractRevertData(error);
    const decoded = data ? decodeRevert(data, basicAccountAbi) : undefined;
    if (decoded) {
      const args = Object.entries(decoded.args)
        .map(([name, value]) => `${name}=${String(value)}`)
        .join(", ");
      return `${decoded.errorName}(${args})`;
    }
    return explainError(error).message;
  }
}

if (import.meta.main) void main().catch((error: unknown) => {
  console.error(`\nrejected run failed: ${explainError(error).message}`);
  if (process.env.DEBUG) console.error(error);
  process.exitCode = 1;
});
