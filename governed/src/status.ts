/**
 * `bun run status`: the account, its rules, the pending queue and recent governed swaps as one
 * JSON document on stdout. The MCP server and the site both read this shape.
 *
 * Everything is read-only. Role-gated views are read as a wallet that holds a role (readAs),
 * because a read sent from 0x0 reverts `NoPermission(0x0)` and looks like "not configured".
 */
import { EngineBlox, explainError, TxAction, txActionName } from "@bloxchain/sdk";
import { formatUnits, parseEventLogs, type Address, type Hex, type Log } from "viem";
import { AGENT_ROLE_NAME, etherscanAddress, etherscanTx, loadConfig } from "./config.js";
import { createClients, readOnlyAccount, wrappers } from "./clients.js";
import { policyAbi, type GovernedSwapSummary } from "./abi.js";
import { readRecord } from "./record.js";

export type PendingView = {
  txId: string;
  status: number;
  statusName: string;
  target: Address;
  executionSelector: Hex;
  operationType: Hex;
  requester: Address;
  releaseTime: string;
  releaseTimeIso: string;
  released: boolean;
  txLink?: string;
};

export type RoleViewOut = {
  name: string;
  hash: Hex;
  exists: boolean;
  wallets: Address[];
  grants: { selector: Hex; actions: string[]; bitmap: number; handlerForSelectors: Hex[] }[];
};

export type StatusDocument = {
  chainId: number;
  explorer: string;
  generatedAt: string;
  account?: Address;
  accountLink?: string;
  owner?: Address;
  agent?: Address;
  broadcaster?: Address;
  policy?: Address;
  policyLink?: string;
  router?: Address;
  timeLockPeriodSec?: string;
  routineCap?: string;
  roles: RoleViewOut[];
  rules: { selector: Hex; name: string; shape: string }[];
  pending: PendingView[];
  swaps: (GovernedSwapSummary & { link: string; formatted: { amountIn: string; settled: string } })[];
  recordedTransactions: Record<string, Hex[]>;
  heldRequests: { txId: string; txHash: Hex; link: string; purpose: string; resolved?: string }[];
  errors: string[];
};

const STATUS_NAMES = ["UNDEFINED", "PENDING", "EXECUTING", "PROCESSING_PAYMENT", "CANCELLED", "COMPLETED", "FAILED"];

export function statusName(status: number): string {
  return STATUS_NAMES[status] ?? String(status);
}

export function summariseBigints(document: StatusDocument): string {
  return JSON.stringify(
    document,
    (_key, value) => (typeof value === "bigint" ? value.toString() : value),
    2,
  );
}

export function ruleShape(cfg: ReturnType<typeof loadConfig>): StatusDocument["rules"] {
  return [
    {
      selector: cfg.selectors.swapRoutine,
      name: "swapRoutine",
      shape: "agent signs, broadcaster executes: capped at routineCap and only on pools with no hook or a clean record",
    },
    {
      selector: cfg.selectors.swapReviewed,
      name: "swapReviewed",
      shape: "agent requests, held for the timelock; the owner approves (early via meta) or cancels; no cap",
    },
    {
      selector: cfg.selectors.approve,
      name: "approve(address,uint256)",
      shape: "the only other thing the account can call: an allowance to the policy on hwETH or hwUSD",
    },
  ];
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const record = readRecord(cfg.recordFile);
  const clients = createClients(cfg);

  const errors: string[] = [];
  const account = (process.env.ACCOUNT_ADDRESS as Address | undefined) ?? record?.account;
  const doc: StatusDocument = {
    chainId: cfg.chainId,
    explorer: cfg.explorer,
    generatedAt: new Date().toISOString(),
    account,
    accountLink: account ? etherscanAddress(account) : undefined,
    owner: record?.owner,
    agent: record?.agent,
    broadcaster: record?.broadcaster,
    policy: cfg.policy,
    policyLink: etherscanAddress(cfg.policy),
    router: cfg.router,
    timeLockPeriodSec: record?.timeLockPeriodSec,
    roles: [],
    rules: ruleShape(cfg),
    pending: [],
    swaps: [],
    recordedTransactions: record?.transactions ?? {},
    heldRequests: (record?.heldRequests ?? []).map((held) => ({
      txId: held.txId,
      txHash: held.txHash,
      link: etherscanTx(held.txHash),
      purpose: held.purpose,
      resolved: held.resolved,
    })),
    errors,
  };

  if (!account) {
    errors.push("no account: run `bun run setup` first");
    process.stdout.write(`${summariseBigints(doc)}\n`);
    return;
  }

  try {
    doc.routineCap = (
      (await clients.publicClient.readContract({ address: cfg.policy, abi: policyAbi, functionName: "routineCap" })) as bigint
    ).toString();
  } catch (error) {
    errors.push(`routineCap: ${explainError(error).message}`);
  }

  // Role-gated reads need a sender that holds a role. The owner from the record is one; fall
  // back to asking the account who its owner is.
  let readAs = record?.owner;
  if (!readAs) {
    try {
      readAs = (await clients.publicClient.readContract({
        address: account,
        abi: [{ type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] }] as const,
        functionName: "owner",
      })) as Address;
      doc.owner = readAs;
    } catch (error) {
      errors.push(`owner: ${explainError(error).message}`);
    }
  }
  if (readAs) {
    try {
      doc.timeLockPeriodSec = (
        (await wrappers(clients.publicClient, undefined, account, cfg.chain).secureOwnable.getTimeLockPeriodSec()) as bigint
      ).toString();
    } catch (error) {
      errors.push(`timeLockPeriodSec: ${explainError(error).message}`);
    }
  }

  if (readAs) {
    const readers = readOnlyAccount(clients.publicClient, account, cfg.chain, readAs);
    const roles: { name: string; hash: Hex }[] = [
      { name: "OWNER_ROLE", hash: EngineBlox.OWNER_ROLE },
      { name: "BROADCASTER_ROLE", hash: EngineBlox.BROADCASTER_ROLE },
      { name: AGENT_ROLE_NAME, hash: cfg.agentRole },
    ];
    for (const role of roles) {
      const row: RoleViewOut = { name: role.name, hash: role.hash, exists: false, wallets: [], grants: [] };
      try {
        await readers.runtimeRBAC.getRole(role.hash);
        row.exists = true;
        row.wallets = await readers.runtimeRBAC.getAuthorizedWallets(role.hash);
        const permissions = await readers.runtimeRBAC.getActiveRolePermissions(role.hash);
        row.grants = permissions.map((permission) => {
          const bitmapValue = Number(permission.grantedActionsBitmap);
          return {
            selector: permission.functionSelector,
            bitmap: bitmapValue,
            actions: EngineBlox.convertBitmapToActions(bitmapValue as never).map((action) => txActionName(action as TxAction)),
            handlerForSelectors: [...permission.handlerForSelectors],
          };
        });
      } catch (error) {
        if (!/ResourceNotFound|NoPermission/.test(explainError(error).errorName)) {
          errors.push(`role ${role.name}: ${explainError(error).message}`);
        }
      }
      doc.roles.push(row);
    }

    try {
      const pendingIds = await readers.guardController.getPendingTransactions(readAs);
      for (const txId of pendingIds) {
        const tx = await readers.guardController.getTransaction(txId, readAs);
        const status = Number(tx.status);
        const releaseTime = BigInt(tx.releaseTime);
        doc.pending.push({
          txId: txId.toString(),
          status,
          statusName: statusName(status),
          target: tx.params.target,
          executionSelector: tx.params.executionSelector,
          operationType: tx.params.operationType,
          requester: tx.params.requester,
          releaseTime: releaseTime.toString(),
          releaseTimeIso: new Date(Number(releaseTime) * 1000).toISOString(),
          released: releaseTime <= BigInt(Math.floor(Date.now() / 1000)),
        });
      }
    } catch (error) {
      errors.push(`pending: ${explainError(error).message}`);
    }
  }

  // Recent governed swaps: the recorded demonstrations first (cheap, exact), then a bounded log
  // scan for anything the record does not know about.
  const seen = new Set<string>();
  const hashes = [
    ...(doc.recordedTransactions.routineSwap ?? []),
    ...(doc.recordedTransactions.approveHeld ?? []),
  ];
  for (const hash of hashes) {
    try {
      const receipt = await clients.publicClient.getTransactionReceipt({ hash });
      collectSwaps(doc, receipt.logs, receipt.transactionHash, seen);
    } catch (error) {
      errors.push(`receipt ${hash}: ${explainError(error).message}`);
    }
  }

  try {
    const latest = await clients.publicClient.getBlockNumber();
    const fallbackWindow = 5_000n;
    const fromBlock = record?.swapsFromBlock
      ? BigInt(record.swapsFromBlock as string)
      : latest > fallbackWindow
        ? latest - fallbackWindow
        : 0n;
    const logs = await clients.publicClient.getLogs({ address: cfg.policy, fromBlock, toBlock: latest });
    const parsed = parseEventLogs({ abi: policyAbi, logs: [...logs], eventName: "GovernedSwap" });
    for (const event of parsed) {
      addSwap(doc, event.args as { account: Address; hook: Address; route: number; amountIn: bigint; settled: bigint }, event.transactionHash, event.blockNumber, seen);
    }
  } catch (error) {
    errors.push(`log scan: ${explainError(error).message}`);
  }

  doc.swaps.sort((a, b) => (a.blockNumber === b.blockNumber ? 0 : a.blockNumber < b.blockNumber ? 1 : -1));
  process.stdout.write(`${summariseBigints(doc)}\n`);
}

function collectSwaps(doc: StatusDocument, logs: readonly Log[], txHash: Hex, seen: Set<string>): void {
  const parsed = parseEventLogs({ abi: policyAbi, logs: [...logs], eventName: "GovernedSwap" });
  for (const event of parsed) {
    // Receipt logs do not carry the block number; the record entry is enough for ordering.
    addSwap(doc, event.args as { account: Address; hook: Address; route: number; amountIn: bigint; settled: bigint }, txHash, 0n, seen);
  }
}

function addSwap(
  doc: StatusDocument,
  args: { account: Address; hook: Address; route: number; amountIn: bigint; settled: bigint },
  txHash: Hex,
  blockNumber: bigint,
  seen: Set<string>,
): void {
  if (seen.has(txHash)) return;
  seen.add(txHash);
  doc.swaps.push({
    ...args,
    txHash,
    blockNumber,
    link: etherscanTx(txHash),
    formatted: {
      amountIn: formatUnits(args.amountIn, 18),
      settled: formatUnits(args.settled, 18),
    },
  });
}

if (import.meta.main) void main().catch((error: unknown) => {
  console.error(`status failed: ${explainError(error).message}`);
  if (process.env.DEBUG) console.error(error);
  process.exitCode = 1;
});
