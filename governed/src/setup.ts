/**
 * `bun run setup`: mint the governed account, wire the rulebook, allow the policy to pull the
 * two tokens, and record every address and hash.
 *
 * Three actors, three keys, no unchecked control:
 * - the **owner** sends the mint (the factory requires `msg.sender == initialOwner`) and signs
 *   every configuration batch and the token allowances;
 * - the **broadcaster** submits those signed batches — it has no authority of its own;
 * - the **agent** is added to HOOKRADAR_AGENT and receives only the grants listed in wiring.ts.
 *
 * Re-running converges: schemas, targets, roles and grants are read first and only what is
 * missing is sent. A mined config batch is not a result, so each receipt is checked for a
 * COMPLETED inner record.
 */
import {
  GUARD_CONTROLLER_FUNCTION_SELECTORS,
  GUARD_CONTROLLER_OPERATION_TYPES,
  RUNTIME_RBAC_FUNCTION_SELECTORS,
  RUNTIME_RBAC_OPERATION_TYPES,
  TxAction,
  assertOwnedAccount,
  explainError,
  guardConfigBatchExecutionParams,
  roleConfigBatchExecutionParams,
} from "@bloxchain/sdk";
import { basicAccountAbi, basicFactoryAbi, erc20Abi } from "@bloxchain/sdk/abi";
import { encodeFunctionData, formatUnits, type Address, type Hex } from "viem";
import {
  ACCOUNT_HWETH_TARGET,
  AGENT_ROLE_NAME,
  MAX_UINT256,
  TIME_LOCK_PERIOD_SEC,
  TOKEN_DECIMALS,
  computePoolId,
  etherscanAddress,
  etherscanTx,
  loadActor,
  loadConfig,
  type Actor,
} from "./config.js";
import {
  balanceOf,
  createClients,
  decimalsOf,
  definitionAddresses,
  factoryFor,
  officialMint,
  readSnapshot,
  wrappers,
  walletFor,
  type Clients,
} from "./clients.js";
import { buildNewMetaTx, reportTx, submitMetaTx } from "./account.js";
import { mintGas, padGas } from "./gas.js";
import { desiredWiring, emptySnapshot, planGuardActions, planRoleActions, sdkEncoders, type PlannedAction } from "./wiring.js";
import { appendTx, emptyRecord, readRecord, writeRecord, type DeploymentRecord } from "./record.js";

const AGENT_ROLE_MAX_WALLETS = 2n;

async function main(): Promise<void> {
  const cfg = loadConfig();
  const owner = loadActor("owner", process.env, cfg.dryRun);
  const agent = loadActor("agent", process.env, cfg.dryRun);
  const broadcaster = loadActor("broadcaster", process.env, cfg.dryRun);

  console.log(`Hook Radar governed setup${cfg.dryRun ? " (dry run: nothing is sent)" : ""}`);
  console.log(`  owner        ${owner.address}  ${etherscanAddress(owner.address)}`);
  console.log(`  agent        ${agent.address}  ${etherscanAddress(agent.address)}`);
  console.log(`  broadcaster  ${broadcaster.address}  ${etherscanAddress(broadcaster.address)}`);
  console.log(`  policy       ${cfg.policy}  ${etherscanAddress(cfg.policy)}`);
  console.log(`  rpc          ${cfg.rpcUrl}`);

  const clients = createClients(cfg);
  const definitions = definitionAddresses(clients);
  const spec = desiredWiring(cfg, { agent: agent.address });
  const encoders = sdkEncoders(clients.publicClient, definitions);
  const existing = readRecord(cfg.recordFile);
  const knownAccount = (process.env.ACCOUNT_ADDRESS as Address | undefined) ?? existing?.account;

  if (cfg.dryRun) {
    await dryRun(cfg, clients, spec, encoders, knownAccount);
    return;
  }

  if (!owner.privateKey || !broadcaster.privateKey) throw new Error("owner and broadcaster key files are required");
  const ownerWallet = walletFor(owner.privateKey, cfg);
  const broadcasterWallet = walletFor(broadcaster.privateKey, cfg);

  // ---- 1. the account (idempotent mint) ----
  const record = existing ?? emptyRecord(cfg.chainId, cfg.explorer);
  const mint = officialMint(clients);
  const factory = factoryFor(clients, ownerWallet, mint, cfg.chain);
  const account = await ensureAccount(cfg, clients, record, knownAccount, factory, owner, broadcaster);

  Object.assign(record, {
    account,
    owner: owner.address,
    agent: agent.address,
    broadcaster: broadcaster.address,
    policy: cfg.policy,
    router: cfg.router,
    factory: mint.factory,
    implementation: mint.implementation,
    timeLockPeriodSec: TIME_LOCK_PERIOD_SEC.toString(),
    tokens: { hwETH: cfg.tokens.hwETH, hwUSD: cfg.tokens.hwUSD },
    pools: {
      noHook: { key: cfg.pools.noHook, poolId: computePoolId(cfg.pools.noHook) },
      flaggedHook: { key: cfg.pools.flaggedHook, poolId: computePoolId(cfg.pools.flaggedHook) },
    },
    roles: { [AGENT_ROLE_NAME]: cfg.agentRole },
    selectors: { ...cfg.selectors },
    operationTypes: { ...cfg.operationTypes },
  } satisfies Partial<DeploymentRecord>);
  writeRecord(cfg.recordFile, record);

  await assertOwnedAccount(clients.publicClient, account, owner.address);
  console.log(`\naccount ${account}  ${etherscanAddress(account)}`);

  const ownerWrappers = wrappers(clients.publicClient, ownerWallet, account, cfg.chain);
  const broadcasterWrappers = wrappers(clients.publicClient, broadcasterWallet, account, cfg.chain);

  // ---- 2. read the wiring as it is ----
  const snapshot = await readSnapshot(ownerWrappers, spec);
  if (snapshot.errors.length > 0) {
    console.log("\nread warnings (the planner treats an unreadable row as absent; on chain that is loud):");
    for (const error of snapshot.errors) console.log(`  - ${error}`);
  }

  // ---- 3. guard config batch: schemas + whitelists ----
  const guardPlan = planGuardActions(snapshot, spec, encoders);
  warn(guardPlan.warnings);
  if (guardPlan.actions.length === 0) {
    console.log("\nguard config: already wired, nothing to send");
  } else {
    printActions("guard config batch", guardPlan.actions);
    const params = guardConfigBatchExecutionParams(
      clients.publicClient,
      definitions.guardController,
      guardPlan.actions.map((planned) => planned.action),
    );
    const metaTx = await buildNewMetaTx({
      cfg,
      publicClient: clients.publicClient,
      guardController: ownerWrappers.guardController,
      account,
      signer: owner.address,
      signerWallet: ownerWallet,
      handlerSelector: GUARD_CONTROLLER_FUNCTION_SELECTORS.GUARD_CONFIG_BATCH_META_SELECTOR,
      action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
      target: account,
      innerGas: cfg.innerBatchGas,
      operationType: GUARD_CONTROLLER_OPERATION_TYPES.CONTROLLER_CONFIG_BATCH,
      executionSelector: GUARD_CONTROLLER_FUNCTION_SELECTORS.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR,
      executionParams: params,
    });
    const { result } = await submitMetaTx({
      publicClient: clients.publicClient,
      account,
      fn: "guardConfigBatchRequestAndApprove",
      metaTx,
      from: broadcaster.address,
      abi: basicAccountAbi,
      label: "guard config",
      send: (gas) =>
        broadcasterWrappers.guardController.guardConfigBatchRequestAndApprove(metaTx, { from: broadcaster.address, gas }),
    });
    const report = await reportTx(clients.publicClient, result, "guard config", { account, abi: basicAccountAbi });
    if (report.failed.length > 0) throw new Error("guard config recorded a FAILED inner transaction — nothing was wired");
    appendTx(record, "guardConfig", report.receipt.transactionHash);
    writeRecord(cfg.recordFile, record);
  }

  // ---- 4. role config batch: role, wallet, grants ----
  const rolePlan = planRoleActions(snapshot, spec, encoders, AGENT_ROLE_MAX_WALLETS);
  warn(rolePlan.warnings);
  // SKIP_ROLE_CONFIG=1: the owner-side snapshot cannot see custom-role grants on some reads; use
  // `bun run status` to confirm the wiring, then skip re-sending a batch that would revert.
  if (process.env.SKIP_ROLE_CONFIG === "1") {
    console.log("\nrole config: skipped (SKIP_ROLE_CONFIG=1)");
  } else if (rolePlan.actions.length === 0) {
    console.log("\nrole config: already wired, nothing to send");
  } else {
    printActions("role config batch", rolePlan.actions);
    const params = roleConfigBatchExecutionParams(
      clients.publicClient,
      definitions.runtimeRBAC,
      rolePlan.actions.map((planned) => planned.action),
    );
    const metaTx = await buildNewMetaTx({
      cfg,
      publicClient: clients.publicClient,
      guardController: ownerWrappers.guardController,
      account,
      signer: owner.address,
      signerWallet: ownerWallet,
      handlerSelector: RUNTIME_RBAC_FUNCTION_SELECTORS.ROLE_CONFIG_BATCH_META_SELECTOR,
      action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
      target: account,
      innerGas: cfg.innerBatchGas,
      operationType: RUNTIME_RBAC_OPERATION_TYPES.ROLE_CONFIG_BATCH,
      executionSelector: RUNTIME_RBAC_FUNCTION_SELECTORS.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR,
      executionParams: params,
    });
    const { result } = await submitMetaTx({
      publicClient: clients.publicClient,
      account,
      fn: "roleConfigBatchRequestAndApprove",
      metaTx,
      from: broadcaster.address,
      abi: basicAccountAbi,
      label: "role config",
      send: (gas) =>
        broadcasterWrappers.runtimeRBAC.roleConfigBatchRequestAndApprove(metaTx, { from: broadcaster.address, gas }),
    });
    const report = await reportTx(clients.publicClient, result, "role config", { account, abi: basicAccountAbi });
    if (report.failed.length > 0) throw new Error("role config recorded a FAILED inner transaction — the role was not wired");
    appendTx(record, "roleConfig", report.receipt.transactionHash);
    writeRecord(cfg.recordFile, record);
  }

  // ---- 5. the owner allows the policy to pull both tokens, from the account ----
  for (const [symbol, token] of Object.entries(cfg.tokens)) {
    const allowance = await readAllowance(clients, token, account, cfg.policy);
    if (allowance > MAX_UINT256 / 2n) {
      console.log(`\nallowance ${symbol}: already max, nothing to send`);
      continue;
    }
    console.log(`\nallowance ${symbol}: ${allowance} -> max for ${cfg.policy}`);
    const approveData = encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [cfg.policy, MAX_UINT256],
    });
    const params = `0x${approveData.slice(2 + 8)}` as Hex;
    const metaTx = await buildNewMetaTx({
      cfg,
      publicClient: clients.publicClient,
      guardController: ownerWrappers.guardController,
      account,
      signer: owner.address,
      signerWallet: ownerWallet,
      handlerSelector: GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR,
      action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
      target: token,
      innerGas: cfg.innerApproveGas,
      operationType: cfg.operationTypes.approve,
      executionSelector: cfg.selectors.approve,
      executionParams: params,
    });
    const { result } = await submitMetaTx({
      publicClient: clients.publicClient,
      account,
      fn: "requestAndApproveExecution",
      metaTx,
      from: broadcaster.address,
      abi: basicAccountAbi,
      label: `approve ${symbol}`,
      send: (gas) =>
        broadcasterWrappers.guardController.requestAndApproveExecution(metaTx, { from: broadcaster.address, gas }),
    });
    const report = await reportTx(clients.publicClient, result, `approve ${symbol}`, { account, abi: basicAccountAbi });
    if (report.failed.length > 0) throw new Error(`approve ${symbol} recorded a FAILED inner transaction`);
    appendTx(record, symbol === "hwETH" ? "approveHwETH" : "approveHwUSD", report.receipt.transactionHash);
    writeRecord(cfg.recordFile, record);
  }

  // ---- 6. fund the account with the token it trades (owner EOA -> account) ----
  await fundAccount(cfg, clients, record, owner, ownerWallet, account);

  // ---- 7. balances, so the demo starts from a known state ----
  await printBalances(cfg, clients, account, owner.address);

  writeRecord(cfg.recordFile, record);
  console.log(`\nrecord written to ${cfg.recordFile}`);
  console.log("next: bun run routine   (allowed)   then   bun run held   (held for the timelock)");
}

/** The mint, or the account the record already names. Never silently a second account. */
async function ensureAccount(
  cfg: ReturnType<typeof loadConfig>,
  clients: Clients,
  record: DeploymentRecord,
  knownAccount: Address | undefined,
  factory: ReturnType<typeof factoryFor>,
  owner: Actor,
  broadcaster: Actor,
): Promise<Address> {
  if (knownAccount) {
    if (!(await factory.isClone(knownAccount))) {
      throw new Error(
        `${knownAccount} is not a clone of ${factory.address}; refusing to write a record that claims it is. ` +
          `Clear ACCOUNT_ADDRESS / ${cfg.recordFile} to mint a new account.`,
      );
    }
    console.log(`\nreusing account ${knownAccount} (minted by the official factory)`);
    return knownAccount;
  }

  const mint = officialMint(clients);
  const cloneParams = {
    initialOwner: owner.address,
    broadcaster: broadcaster.address,
    recovery: owner.address,
    timeLockPeriodSec: TIME_LOCK_PERIOD_SEC,
  };

  let estimate: bigint | undefined;
  try {
    estimate = await clients.publicClient.estimateContractGas({
      address: mint.factory,
      abi: basicFactoryAbi,
      functionName: "cloneBlox",
      args: [cloneParams],
      account: owner.address,
    });
  } catch (error) {
    console.log(`mint estimate unavailable (${explainError(error).message}); using the catalog limit alone`);
  }
  const gas = mintGas(mint.gasLimit, estimate, mint.maxTxGas);
  console.log(`\nminting a BasicAccount (owner=${owner.address}, broadcaster=${broadcaster.address}, timelock=1 day)`);
  console.log(`  gas ${gas} (catalog ${mint.gasLimit}${estimate ? `, estimate×2 ${estimate * 2n}` : ""}${mint.maxTxGas ? `, network max ${mint.maxTxGas}` : ""})`);

  // Strict pre-flight by default. MINT_SIMULATION_MODE=warn-only is the documented escape when a
  // public gateway refuses an eth_call at the catalog gas but accepts the send.
  const simulationMode = (process.env.MINT_SIMULATION_MODE ?? "strict") as "strict" | "warn-only" | "skip";
  const result = await factory.cloneBlox(cloneParams, { from: owner.address, gas, simulationMode });
  const receipt = await result.wait();
  console.log(`mint                  ${receipt.status === "success" ? "ok       " : "REVERTED "} ${etherscanTx(receipt.transactionHash)}`);
  const account = factory.cloneAddressFromReceipt(receipt);
  if (!account) throw new Error("the mint receipt has no BloxCloned event");
  appendTx(record, "mint", receipt.transactionHash);
  record.account = account;
  writeRecord(cfg.recordFile, record);
  return account;
}

async function fundAccount(
  cfg: ReturnType<typeof loadConfig>,
  clients: Clients,
  record: DeploymentRecord,
  owner: Actor,
  ownerWallet: ReturnType<typeof walletFor>,
  account: Address,
): Promise<void> {
  const have = await balanceOf(clients.publicClient, cfg.tokens.hwETH, account);
  if (have >= ACCOUNT_HWETH_TARGET) {
    console.log(`\nfunding: the account already holds ${formatUnits(have, TOKEN_DECIMALS)} hwETH`);
    return;
  }
  if (process.env.FUND_ACCOUNT === "false") {
    console.log(`\nfunding: skipped (FUND_ACCOUNT=false); the account holds ${formatUnits(have, TOKEN_DECIMALS)} hwETH`);
    return;
  }
  const ownerBalance = await balanceOf(clients.publicClient, cfg.tokens.hwETH, owner.address);
  const amount = ACCOUNT_HWETH_TARGET - have;
  if (ownerBalance < amount) {
    throw new Error(
      `owner ${owner.address} holds ${formatUnits(ownerBalance, TOKEN_DECIMALS)} hwETH and needs ` +
        `${formatUnits(amount, TOKEN_DECIMALS)} to top the account up to ${formatUnits(ACCOUNT_HWETH_TARGET, TOKEN_DECIMALS)}`,
    );
  }

  const gas = await clients.publicClient.estimateContractGas({
    address: cfg.tokens.hwETH,
    abi: erc20Abi,
    functionName: "transfer",
    args: [account, amount],
    account: owner.address,
  });
  const hash = await ownerWallet.writeContract({
    account: ownerWallet.account!,
    chain: cfg.chain,
    address: cfg.tokens.hwETH,
    abi: erc20Abi,
    functionName: "transfer",
    args: [account, amount],
    gas: padGas(gas),
  });
  const receipt = await clients.publicClient.waitForTransactionReceipt({ hash });
  console.log(`fund hwETH            ${receipt.status === "success" ? "ok       " : "REVERTED "} ${etherscanTx(hash)}`);
  console.log(`  ${formatUnits(amount, TOKEN_DECIMALS)} hwETH from the owner EOA into the account`);
  appendTx(record, "fund", hash);
  writeRecord(cfg.recordFile, record);
}

async function printBalances(cfg: ReturnType<typeof loadConfig>, clients: Clients, account: Address, owner: Address): Promise<void> {
  console.log("\nbalances");
  for (const [symbol, token] of Object.entries(cfg.tokens)) {
    const decimals = await decimalsOf(clients.publicClient, token).catch(() => TOKEN_DECIMALS);
    const accountBalance = await balanceOf(clients.publicClient, token, account);
    const ownerBalance = await balanceOf(clients.publicClient, token, owner);
    console.log(`  ${symbol.padEnd(7)} account ${formatUnits(accountBalance, decimals)}  owner ${formatUnits(ownerBalance, decimals)}`);
  }
}

async function readAllowance(clients: Clients, token: Address, owner: Address, spender: Address): Promise<bigint> {
  const allowance = await clients.publicClient.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [owner, spender],
  });
  return allowance as bigint;
}

function warn(warnings: string[]): void {
  for (const warning of warnings) console.log(`  warning: ${warning}`);
}

function printActions(title: string, actions: PlannedAction<unknown>[]): void {
  console.log(`\n${title}: ${actions.length} action${actions.length === 1 ? "" : "s"}`);
  actions.forEach((planned, index) => console.log(`  ${index + 1}. ${planned.kind}: ${planned.description}`));
}

async function dryRun(
  cfg: ReturnType<typeof loadConfig>,
  clients: Clients,
  spec: ReturnType<typeof desiredWiring>,
  encoders: ReturnType<typeof sdkEncoders>,
  knownAccount: Address | undefined,
): Promise<void> {
  let snapshot = emptySnapshot();
  if (knownAccount) {
    console.log(`\nreading the current wiring of ${knownAccount} …`);
    try {
      const owner = loadActor("owner", process.env, true);
      const readWrappers = wrappers(
        clients.publicClient,
        owner.privateKey ? walletFor(owner.privateKey, cfg) : undefined,
        knownAccount,
        cfg.chain,
      );
      snapshot = await readSnapshot(readWrappers, spec);
      if (snapshot.errors.length > 0) console.log(`  partial read: ${snapshot.errors.join("; ")}`);
    } catch (error) {
      console.log(`  reads unavailable (${explainError(error).message}); printing the full plan instead`);
    }
  } else {
    console.log("\nno account yet: printing the full plan a fresh account needs");
  }

  const guardPlan = planGuardActions(snapshot, spec, encoders);
  const rolePlan = planRoleActions(snapshot, spec, encoders, AGENT_ROLE_MAX_WALLETS);

  console.log("\n1. mint a BasicAccount: BasicFactory.cloneBlox, sent by the owner EOA");
  console.log("   gas = max(catalog sendWithGasLimit, estimate×2), clamped to the network's maxTxGas");
  printActions("2. guard config batch (owner signs, broadcaster submits)", guardPlan.actions);
  console.log(`   meta-tx: target = the account, executeGuardConfigBatch, inner gas ${cfg.innerBatchGas}`);
  printActions("3. role config batch (owner signs, broadcaster submits)", rolePlan.actions);
  console.log(`   meta-tx: target = the account, executeRoleConfigBatch, inner gas ${cfg.innerBatchGas}`);
  Object.entries(cfg.tokens).forEach(([symbol, token], index) => {
    console.log(`4.${index + 1} allowance ${symbol}: ${token} approves ${cfg.policy} for max`);
    console.log("   meta-tx: approve(address,uint256) through requestAndApproveExecution, owner signs, broadcaster submits");
  });
  console.log("5. fund the account with hwETH from the owner EOA (direct ERC-20 transfer)");
  warn([...guardPlan.warnings, ...rolePlan.warnings]);
  console.log(`\ndry run: ${guardPlan.actions.length + rolePlan.actions.length} config actions planned, nothing sent`);
}

if (import.meta.main) void main().catch((error: unknown) => {
  console.error(`\nsetup failed: ${explainError(error).message}`);
  if (process.env.DEBUG) console.error(error);
  process.exitCode = 1;
});
