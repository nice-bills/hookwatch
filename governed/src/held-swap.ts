/**
 * `bun run held`: the agent requests a swap through `swapReviewed` with the time delay.
 *
 * The request is *held*: it is recorded PENDING with a `releaseTime` one day out, and nothing
 * executes. The agent can create this request and nothing else on this selector — it cannot
 * approve it, and it cannot cancel anyone else's.
 */
import { GUARD_CONTROLLER_FUNCTION_SELECTORS, explainError, txIdFromReceipt } from "@bloxchain/sdk";
import { basicAccountAbi } from "@bloxchain/sdk/abi";
import { formatUnits } from "viem";
import {
  REVIEWED_AMOUNT_IN,
  TOKEN_DECIMALS,
  etherscanAddress,
  etherscanTx,
  loadActor,
  loadConfig,
} from "./config.js";
import { createClients, walletFor } from "./clients.js";
import { minOutFromQuote, quoteAmountOut, swapCalldata } from "./account.js";
import { padGas } from "./gas.js";
import { appendTx, readRecord, rememberHeldRequest, writeRecord } from "./record.js";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const agent = loadActor("agent", process.env, cfg.dryRun);

  const record = readRecord(cfg.recordFile);
  const account = (process.env.ACCOUNT_ADDRESS as `0x${string}` | undefined) ?? record?.account;
  if (!account) throw new Error("no account: run `bun run setup` first, or set ACCOUNT_ADDRESS");

  const clients = createClients(cfg);
  const quote = await quoteAmountOut(clients.publicClient, cfg.quoter, cfg.pools.noHook, true, REVIEWED_AMOUNT_IN);
  const minOut = quote.amountOut === undefined ? 0n : minOutFromQuote(quote.amountOut);
  const params = swapCalldata(cfg.pools.noHook, true, REVIEWED_AMOUNT_IN, minOut);

  console.log(`held swap request: ${formatUnits(REVIEWED_AMOUNT_IN, TOKEN_DECIMALS)} hwETH (over the 1 hwETH routine cap)`);
  console.log(`  account     ${account}  ${etherscanAddress(account)}`);
  console.log(`  agent       ${agent.address} (requests; cannot approve)`);
  console.log(`  policy      ${cfg.policy}`);
  if (quote.amountOut !== undefined) {
    console.log(`  quote       ${formatUnits(quote.amountOut, TOKEN_DECIMALS)} hwUSD; minOut ${formatUnits(minOut, TOKEN_DECIMALS)} (99%)`);
  }
  console.log(`  call        executeWithTimeLock(${cfg.policy}, 0, swapReviewed, <params>, ${cfg.innerSwapGas}, ${cfg.operationTypes.swapReviewed})`);

  if (cfg.dryRun) {
    console.log("\ndry run: the agent would call executeWithTimeLock directly (it pays its own gas here)");
    console.log(`  selector    swapReviewed (${cfg.selectors.swapReviewed})`);
    console.log(`  handler     executeWithTimeLock (${GUARD_CONTROLLER_FUNCTION_SELECTORS.EXECUTE_WITH_TIMELOCK_SELECTOR})`);
    console.log("  the record would be PENDING until the owner approves or cancels");
    return;
  }

  if (!agent.privateKey) throw new Error("agent key file is required");
  const agentWallet = walletFor(agent.privateKey, cfg);

  const gas = padGas(
    await clients.publicClient.estimateContractGas({
      address: account,
      abi: basicAccountAbi,
      functionName: "executeWithTimeLock",
      args: [cfg.policy, 0n, cfg.selectors.swapReviewed, params, cfg.innerSwapGas, cfg.operationTypes.swapReviewed],
      account: agent.address,
    }),
  );
  const hash = await agentWallet.writeContract({
    account: agentWallet.account!,
    chain: cfg.chain,
    address: account,
    abi: basicAccountAbi,
    functionName: "executeWithTimeLock",
    args: [cfg.policy, 0n, cfg.selectors.swapReviewed, params, cfg.innerSwapGas, cfg.operationTypes.swapReviewed],
    gas,
  });
  const receipt = await clients.publicClient.waitForTransactionReceipt({ hash });
  console.log(`request               ${receipt.status === "success" ? "ok       " : "REVERTED "} ${etherscanTx(hash)}`);
  if (receipt.status !== "success") throw new Error("the request transaction reverted; check the account's grants");

  const txId = txIdFromReceipt(receipt, { address: account });
  if (txId === undefined) throw new Error("the receipt has no TransactionEvent; cannot name the txId");
  const tx = await clients.publicClient.readContract({
    address: account,
    abi: basicAccountAbi,
    functionName: "getTransaction",
    args: [txId],
    account: agent.address,
  });
  const releaseTime = (tx as { releaseTime: bigint }).releaseTime;
  const status = Number((tx as { status: number }).status);

  console.log(`\nheld: txId ${txId} is PENDING (status ${status}) until ${new Date(Number(releaseTime) * 1000).toISOString()}`);
  console.log(`  approve early (meta, no delay): bun run approve ${txId}`);
  console.log(`  cancel:                        bun run cancel ${txId}`);

  if (record) {
    appendTx(record, "heldSwap", hash);
    rememberHeldRequest(record, {
      txId: txId.toString(),
      txHash: hash,
      purpose: `swapReviewed ${formatUnits(REVIEWED_AMOUNT_IN, TOKEN_DECIMALS)} hwETH -> hwUSD`,
      createdAt: new Date().toISOString(),
    });
    writeRecord(cfg.recordFile, record);
  }
}

if (import.meta.main) void main().catch((error: unknown) => {
  console.error(`\nheld request failed: ${explainError(error).message}`);
  if (process.env.DEBUG) console.error(error);
  process.exitCode = 1;
});
