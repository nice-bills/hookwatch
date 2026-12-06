/**
 * `bun run routine`: the agent signs a swap through `swapRoutine` and the broadcaster lands it.
 *
 * This is the allowed path. Two independent things make it safe to leave unattended:
 * on chain, the policy refuses more than `routineCap` and any pool that is not known-safe or is
 * flagged; in Bloxchain, the agent may only *sign* — someone else submits, so the agent never
 * holds funds and cannot move them anywhere but the policy's reviewed route.
 */
import {
  GUARD_CONTROLLER_FUNCTION_SELECTORS,
  GuardController,
  TxAction,
  explainError,
} from "@bloxchain/sdk";
import { basicAccountAbi, erc20Abi } from "@bloxchain/sdk/abi";
import { formatUnits, parseEventLogs } from "viem";
import {
  AGENT_ROLE_NAME,
  ROUTINE_AMOUNT_IN,
  TOKEN_DECIMALS,
  etherscanAddress,
  etherscanTx,
  loadActor,
  loadConfig,
} from "./config.js";
import { balanceOf, createClients, readOnlyAccount, walletFor } from "./clients.js";
import { buildNewMetaTx, minOutFromQuote, quoteAmountOut, reportTx, swapCalldata, submitMetaTx } from "./account.js";
import { policyAbi } from "./abi.js";
import { appendTx, readRecord, writeRecord } from "./record.js";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const agent = loadActor("agent", process.env, cfg.dryRun);
  const broadcaster = loadActor("broadcaster", process.env, cfg.dryRun);

  const record = readRecord(cfg.recordFile);
  const account = (process.env.ACCOUNT_ADDRESS as `0x${string}` | undefined) ?? record?.account;
  if (!account) throw new Error(`no account: run \`bun run setup\` first, or set ACCOUNT_ADDRESS`);

  const clients = createClients(cfg);
  const policy = cfg.policy;

  const quote = await quoteAmountOut(clients.publicClient, cfg.quoter, cfg.pools.noHook, true, ROUTINE_AMOUNT_IN);
  const minOut = quote.amountOut === undefined ? 0n : minOutFromQuote(quote.amountOut);
  const params = swapCalldata(cfg.pools.noHook, true, ROUTINE_AMOUNT_IN, minOut);

  console.log(`routine swap: ${formatUnits(ROUTINE_AMOUNT_IN, TOKEN_DECIMALS)} hwETH -> hwUSD on the no-hook pool`);
  console.log(`  account     ${account}  ${etherscanAddress(account)}`);
  console.log(`  agent       ${agent.address} (signs, never submits)`);
  console.log(`  broadcaster ${broadcaster.address} (submits, has no authority)`);
  console.log(`  policy      ${policy}`);
  if (quote.amountOut === undefined) {
    console.log(`  quote       unavailable (${quote.error}); minOut falls back to 0 and the router's Protect mode is the guard`);
  } else {
    console.log(`  quote       ${formatUnits(quote.amountOut, TOKEN_DECIMALS)} hwUSD; minOut ${formatUnits(minOut, TOKEN_DECIMALS)} (99%)`);
  }
  console.log(`  call        swapRoutine(${poolLabel(cfg)}, true, ${ROUTINE_AMOUNT_IN}, ${minOut})`);

  if (cfg.dryRun) {
    console.log("\ndry run: the agent would sign this meta-transaction and the broadcaster would submit it");
    console.log(`  handler     requestAndApproveExecution (${GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR})`);
    console.log(`  action      SIGN_META_REQUEST_AND_APPROVE`);
    console.log(`  target      ${policy}`);
    console.log(`  selector    swapRoutine (${cfg.selectors.swapRoutine})`);
    console.log(`  operation   ${cfg.operationTypes.swapRoutine}`);
    console.log(`  inner gas   ${cfg.innerSwapGas}`);
    return;
  }

  if (!agent.privateKey || !broadcaster.privateKey) throw new Error("agent and broadcaster key files are required");
  const agentWallet = walletFor(agent.privateKey, cfg);
  const broadcasterWallet = walletFor(broadcaster.privateKey, cfg);
  const agentView = new GuardController(clients.publicClient, agentWallet, account, cfg.chain);

  // Preconditions the chain would revert, stated before a key is used: the account holds the
  // input and the allowance the policy pulls through is still in place.
  const cap = (await clients.publicClient.readContract({ address: policy, abi: policyAbi, functionName: "routineCap" })) as bigint;
  if (ROUTINE_AMOUNT_IN > cap) {
    throw new Error(`amountIn ${ROUTINE_AMOUNT_IN} is over the policy's routine cap ${cap}; use \`bun run held\` instead`);
  }
  const held = await balanceOf(clients.publicClient, cfg.tokens.hwETH, account);
  if (held < ROUTINE_AMOUNT_IN) {
    throw new Error(`the account holds ${formatUnits(held, TOKEN_DECIMALS)} hwETH; needs ${formatUnits(ROUTINE_AMOUNT_IN, TOKEN_DECIMALS)}. Run setup with funding.`);
  }
  const allowance = (await clients.publicClient.readContract({
    address: cfg.tokens.hwETH,
    abi: erc20Abi,
    functionName: "allowance",
    args: [account, policy],
  })) as bigint;
  if (allowance < ROUTINE_AMOUNT_IN) {
    throw new Error(
      `the account has allowed the policy ${allowance} of hwETH; needs ${ROUTINE_AMOUNT_IN}. ` +
        `Run \`bun run setup\` (the owner approves the policy for max from the account).`,
    );
  }

  const metaTx = await buildNewMetaTx({
    cfg,
    publicClient: clients.publicClient,
    guardController: agentView,
    account,
    signer: agent.address,
    signerWallet: agentWallet,
    handlerSelector: GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR,
    action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
    target: policy,
    innerGas: cfg.innerSwapGas,
    operationType: cfg.operationTypes.swapRoutine,
    executionSelector: cfg.selectors.swapRoutine,
    executionParams: params,
  });
  console.log(`\nsigned by ${AGENT_ROLE_NAME} ${agent.address}; submitting as broadcaster`);

  const asBroadcaster = new GuardController(clients.publicClient, broadcasterWallet, account, cfg.chain);
  const { result } = await submitMetaTx({
    publicClient: clients.publicClient,
    account,
    fn: "requestAndApproveExecution",
    metaTx,
    from: broadcaster.address,
    abi: basicAccountAbi,
    label: "routine swap",
    send: (gas) => asBroadcaster.requestAndApproveExecution(metaTx, { from: broadcaster.address, gas }),
  });

  const report = await reportTx(clients.publicClient, result, "routine swap", { account, abi: policyAbi });
  const swaps = parseEventLogs({ abi: policyAbi, logs: report.receipt.logs, eventName: "GovernedSwap" });
  for (const swap of swaps) {
    console.log(
      `  policy settled ${formatUnits((swap.args as { settled: bigint }).settled, TOKEN_DECIMALS)} hwUSD ` +
        `for route ${(swap.args as { route: number }).route} through hook ${(swap.args as { hook: string }).hook}`,
    );
  }
  if (report.failed.length > 0) {
    const failure = report.failed[0]?.failure;
    throw new Error(`the account swallowed the swap as FAILED: ${failure?.errorName ?? "unknown"} ${failure?.message ?? ""}`);
  }

  if (record) {
    appendTx(record, "routineSwap", report.receipt.transactionHash);
    record.swapsFromBlock ??= report.receipt.blockNumber.toString();
    writeRecord(cfg.recordFile, record);
  }
  console.log(`\nallowed: ${etherscanTx(report.receipt.transactionHash)}`);
}

function poolLabel(cfg: ReturnType<typeof loadConfig>): string {
  const key = cfg.pools.noHook;
  return `{${key.currency0},${key.currency1},${key.fee},${key.tickSpacing},${key.hooks}}`;
}

if (import.meta.main) void main().catch((error: unknown) => {
  console.error(`\nroutine swap failed: ${explainError(error).message}`);
  if (process.env.DEBUG) console.error(error);
  process.exitCode = 1;
});
