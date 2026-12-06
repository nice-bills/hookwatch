/**
 * `governed_status`: read the live Bloxchain governed demo account on Sepolia.
 *
 * Everything here is read-only and uses plain ABIs: the same calls `governed/src/status.ts`
 * makes through the Bloxchain wrappers, without importing the SDK. Role-gated views are sent
 * from the owner, because a call from 0x0 reverts `NoPermission(0x0)`.
 *
 * The recorded demo transactions come from the bundled `mcp/data/governed.sepolia.json` copy.
 * Live reads have one 10 s budget and fail soft: whatever answered is returned, and every
 * failed read is named in `errors`.
 */
import { readFileSync } from "node:fs";
import {
  formatUnits,
  getAddress,
  parseEventLogs,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
} from "viem";
import { SEPOLIA_CHAIN_ID, createRpcClient } from "@hookwatch/sdk";
import { firstLine, withTimeoutMs } from "./tools.js";

const EXPLORER = "https://sepolia.etherscan.io";
const DEFAULT_BUDGET_MS = 10_000;
const DEFAULT_LOG_WINDOW = 5_000n;
const TOKEN_DECIMALS = 18;
const STATUS_NAMES = ["UNDEFINED", "PENDING", "EXECUTING", "PROCESSING_PAYMENT", "CANCELLED", "COMPLETED", "FAILED"];
const SELECTOR_LABELS: Record<string, string> = {
  "0xeb35f9fa": "swapRoutine",
  "0x7664d7d3": "swapReviewed",
  "0x095ea7b3": "approve",
  "0xa9059cbb": "erc20Transfer",
};

export type GovernedRecordedTx = {
  id: string;
  label: string;
  txHash: Hex;
};

export type GovernedHeldRequest = {
  txId: string;
  txHash: Hex;
  purpose: string;
  resolved?: string;
};

/** The bundled, address-and-hash-only view of `governed/deployment.sepolia.json`. */
export type GovernedData = {
  account: Address;
  owner: Address;
  agent: Address;
  broadcaster: Address;
  policy: Address;
  tokens: { hwETH: Address; hwUSD: Address };
  transactions: GovernedRecordedTx[];
  heldRequests: GovernedHeldRequest[];
};

/** Minimal policy surface: the routine cap and the executed-swap event. */
const policyAbi = [
  {
    type: "function",
    name: "routineCap",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint128" }],
  },
  {
    type: "event",
    name: "GovernedSwap",
    inputs: [
      { name: "account", type: "address", indexed: true },
      { name: "hook", type: "address", indexed: true },
      { name: "route", type: "uint8", indexed: false },
      { name: "amountIn", type: "uint128", indexed: false },
      { name: "settled", type: "uint256", indexed: false },
    ],
  },
] as const;

/** The account views `governed/src/status.ts` reads, copied as plain ABI entries. */
const accountAbi = [
  {
    type: "function",
    name: "owner",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "getTimeLockPeriodSec",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "getPendingTransactions",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256[]" }],
  },
  {
    type: "function",
    name: "getTransaction",
    stateMutability: "view",
    inputs: [{ name: "txId", type: "uint256" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "txId", type: "uint256" },
          { name: "releaseTime", type: "uint256" },
          { name: "status", type: "uint8" },
          {
            name: "params",
            type: "tuple",
            components: [
              { name: "requester", type: "address" },
              { name: "target", type: "address" },
              { name: "value", type: "uint256" },
              { name: "gasLimit", type: "uint256" },
              { name: "operationType", type: "bytes32" },
              { name: "executionSelector", type: "bytes4" },
              { name: "executionParams", type: "bytes" },
            ],
          },
          { name: "message", type: "bytes32" },
          { name: "resultHash", type: "bytes32" },
          {
            name: "payment",
            type: "tuple",
            components: [
              { name: "recipient", type: "address" },
              { name: "nativeTokenAmount", type: "uint256" },
              { name: "erc20TokenAddress", type: "address" },
              { name: "erc20TokenAmount", type: "uint256" },
            ],
          },
        ],
      },
    ],
  },
] as const;

const erc20Abi = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

type TxRecord = {
  txId: bigint;
  releaseTime: bigint;
  status: number;
  params: {
    requester: Address;
    target: Address;
    executionSelector: Hex;
    operationType: Hex;
  };
};

type PendingRow = {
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
  purpose: string | null;
  txHash: Hex | null;
  link: string | null;
};

type SwapRow = {
  txHash: Hex;
  hook: Address;
  route: number;
  routeName: string;
  amountIn: string;
  settled: string;
  link: string;
};

export type GovernedStatusDeps = {
  /** Tests only: replaces the Sepolia RPC client. */
  publicClient?: Pick<PublicClient, "readContract" | "getLogs" | "getBlockNumber">;
  /** Tests only: replaces the bundled deployment copy. */
  data?: GovernedData;
  /** Tests only: clock. Defaults to Date.now. */
  now?: () => number;
  /** Tests only: overall budget. Defaults to MCP_GOVERNED_STATUS_MS or 10 s. */
  budgetMs?: number;
};

let bundledCache: GovernedData | null = null;

/** The committed copy of the deployment record, trimmed to addresses, hashes, ids and labels. */
export function bundledGovernedData(): GovernedData {
  if (!bundledCache) {
    const url = new URL("../data/governed.sepolia.json", import.meta.url);
    const raw = JSON.parse(readFileSync(url, "utf8")) as GovernedData;
    bundledCache = {
      account: getAddress(raw.account),
      owner: getAddress(raw.owner),
      agent: getAddress(raw.agent),
      broadcaster: getAddress(raw.broadcaster),
      policy: getAddress(raw.policy),
      tokens: { hwETH: getAddress(raw.tokens.hwETH), hwUSD: getAddress(raw.tokens.hwUSD) },
      transactions: raw.transactions,
      heldRequests: raw.heldRequests,
    };
  }
  return bundledCache;
}

function budgetFromEnv(): number {
  const value = Number(process.env.MCP_GOVERNED_STATUS_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_BUDGET_MS;
}

function logWindow(): bigint {
  const value = Number(process.env.MCP_GOVERNED_LOG_WINDOW);
  return Number.isFinite(value) && value > 0 ? BigInt(Math.floor(value)) : DEFAULT_LOG_WINDOW;
}

function statusName(status: number): string {
  return STATUS_NAMES[status] ?? String(status);
}

function txLink(hash: Hex): string {
  return `${EXPLORER}/tx/${hash}`;
}

function addressLink(address: Address): string {
  return `${EXPLORER}/address/${address}`;
}

function tokens(raw: bigint): string {
  return formatUnits(raw, TOKEN_DECIMALS);
}

function lastOf(data: GovernedData, id: string): GovernedRecordedTx | null {
  for (let index = data.transactions.length - 1; index >= 0; index -= 1) {
    const entry = data.transactions[index]!;
    if (entry.id === id) return entry;
  }
  return null;
}

function txView(entry: GovernedRecordedTx | null) {
  if (!entry) return null;
  return { id: entry.id, label: entry.label, txHash: entry.txHash, link: txLink(entry.txHash) };
}

function orderLabel(selector: string | undefined): string {
  if (!selector) return "request";
  return SELECTOR_LABELS[selector.toLowerCase()] ?? selector;
}

/**
 * Read the governed account now. Partial results are the contract: each read fails on its
 * own, the deadline caps the whole call, and the returned document says what failed.
 */
export async function governedStatusTool(
  deps: GovernedStatusDeps = {},
): Promise<{ text: string; json: Record<string, unknown> }> {
  const data = deps.data ?? bundledGovernedData();
  const client = deps.publicClient ?? createRpcClient();
  const nowMs = deps.now ?? Date.now;
  const deadline = nowMs() + (deps.budgetMs ?? budgetFromEnv());

  const within = <T,>(label: string, task: () => Promise<T>): Promise<T> => {
    const remaining = deadline - nowMs();
    if (remaining <= 0) return Promise.reject(new Error(`${label}: time budget ran out`));
    return withTimeoutMs(label, task(), remaining);
  };

  const read = <T,>(label: string, task: () => Promise<T>) => within(label, task);

  const [capResult, ethResult, usdResult, lockResult, pendingResult, swapsResult] = await Promise.allSettled([
    read("routineCap", () =>
      client.readContract({ address: data.policy, abi: policyAbi, functionName: "routineCap" }),
    ),
    read("hwETH balance", () =>
      client.readContract({
        address: data.tokens.hwETH,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [data.account],
      }),
    ),
    read("hwUSD balance", () =>
      client.readContract({
        address: data.tokens.hwUSD,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [data.account],
      }),
    ),
    read("timeLockPeriodSec", () =>
      client.readContract({
        address: data.account,
        abi: accountAbi,
        functionName: "getTimeLockPeriodSec",
        account: data.owner,
      }),
    ),
    read("pending requests", async (): Promise<TxRecord[]> => {
      const ids = (await client.readContract({
        address: data.account,
        abi: accountAbi,
        functionName: "getPendingTransactions",
        account: data.owner,
      })) as readonly bigint[];
      const rows: TxRecord[] = [];
      for (const txId of ids) {
        const record = (await client.readContract({
          address: data.account,
          abi: accountAbi,
          functionName: "getTransaction",
          args: [txId],
          account: data.owner,
        })) as TxRecord;
        rows.push(record);
      }
      return rows;
    }),
    read("GovernedSwap log scan", async (): Promise<SwapRow[]> => {
      const latest = await client.getBlockNumber();
      const window = logWindow();
      const fromBlock = latest > window ? latest - window : 0n;
      const logs = await client.getLogs({ address: data.policy, fromBlock, toBlock: latest });
      const parsed = parseEventLogs({
        abi: policyAbi,
        logs: [...(logs as readonly Log[])],
        eventName: "GovernedSwap",
      });
      return parsed.map((event) => {
        const args = event.args as { account: Address; hook: Address; route: number; amountIn: bigint; settled: bigint };
        return {
          txHash: event.transactionHash,
          hook: args.hook,
          route: Number(args.route),
          routeName: Number(args.route) === 0 ? "routine" : Number(args.route) === 1 ? "reviewed" : String(args.route),
          amountIn: tokens(args.amountIn),
          settled: tokens(args.settled),
          link: txLink(event.transactionHash),
        };
      });
    }),
  ]);

  const errors: string[] = [];
  const note = (label: string, result: PromiseSettledResult<unknown>): void => {
    if (result.status === "rejected") errors.push(`${label}: ${firstLine(result.reason)}`);
  };
  note("routineCap", capResult);
  note("hwETH balance", ethResult);
  note("hwUSD balance", usdResult);
  note("timeLockPeriodSec", lockResult);
  note("pending requests", pendingResult);
  note("GovernedSwap log scan", swapsResult);

  const routineCapRaw = capResult.status === "fulfilled" ? (capResult.value as bigint) : null;
  const routineCapLabel = routineCapRaw !== null ? tokens(routineCapRaw) : "1";
  const hwETH = ethResult.status === "fulfilled" ? (ethResult.value as bigint) : null;
  const hwUSD = usdResult.status === "fulfilled" ? (usdResult.value as bigint) : null;
  const timeLockPeriodSec = lockResult.status === "fulfilled" ? (lockResult.value as bigint) : null;
  const swaps = swapsResult.status === "fulfilled" ? (swapsResult.value as SwapRow[]) : [];

  const pending: PendingRow[] = (pendingResult.status === "fulfilled" ? pendingResult.value : []).map((record) => {
    const txId = record.txId.toString();
    const releaseTime = BigInt(record.releaseTime);
    const held = data.heldRequests.find((request) => request.txId === txId);
    return {
      txId,
      status: Number(record.status),
      statusName: statusName(Number(record.status)),
      target: record.params.target,
      executionSelector: record.params.executionSelector,
      operationType: record.params.operationType,
      requester: record.params.requester,
      releaseTime: releaseTime.toString(),
      releaseTimeIso: new Date(Number(releaseTime) * 1000).toISOString(),
      released: releaseTime > 0n && releaseTime <= BigInt(Math.floor(nowMs() / 1000)),
      purpose: held?.purpose ?? null,
      txHash: held?.txHash ?? null,
      link: held ? txLink(held.txHash) : null,
    };
  });

  const allowed = txView(lastOf(data, "routineSwap"));
  const held = txView(lastOf(data, "heldSwap"));
  const rejected = txView(lastOf(data, "rejection"));

  const rules = [
    `Routine: up to ${routineCapLabel} hwETH through a hook Hook Radar has recorded clean → runs at once.`,
    "Bigger or unrecorded → held for the owner.",
    "Flagged hooks, token transfers out → rejected on chain.",
  ];

  const json: Record<string, unknown> = {
    chainId: SEPOLIA_CHAIN_ID,
    chain: "sepolia",
    account: data.account,
    accountLink: addressLink(data.account),
    owner: data.owner,
    ownerLink: addressLink(data.owner),
    agent: data.agent,
    agentLink: addressLink(data.agent),
    broadcaster: data.broadcaster,
    broadcasterLink: addressLink(data.broadcaster),
    policy: data.policy,
    policyLink: addressLink(data.policy),
    rules,
    routineCap: routineCapRaw !== null ? { raw: routineCapRaw.toString(), tokens: routineCapLabel } : null,
    timeLockPeriodSec: timeLockPeriodSec?.toString() ?? null,
    balances: {
      hwETH: {
        symbol: "hwETH",
        address: data.tokens.hwETH,
        decimals: TOKEN_DECIMALS,
        raw: hwETH?.toString() ?? null,
        tokens: hwETH !== null ? tokens(hwETH) : null,
        link: addressLink(data.tokens.hwETH),
      },
      hwUSD: {
        symbol: "hwUSD",
        address: data.tokens.hwUSD,
        decimals: TOKEN_DECIMALS,
        raw: hwUSD?.toString() ?? null,
        tokens: hwUSD !== null ? tokens(hwUSD) : null,
        link: addressLink(data.tokens.hwUSD),
      },
    },
    pending,
    transactions: { allowed, held, rejected },
    demoTransactions: data.transactions.map((entry) => ({ ...entry, link: txLink(entry.txHash) })),
    recentSwaps: swaps,
    errors,
  };

  const balanceLine =
    hwETH !== null && hwUSD !== null
      ? `Balances: ${tokens(hwETH)} hwETH, ${tokens(hwUSD)} hwUSD.`
      : hwETH !== null
        ? `Balances: ${tokens(hwETH)} hwETH (hwUSD unreadable just now).`
        : hwUSD !== null
          ? `Balances: hwETH unreadable just now, ${tokens(hwUSD)} hwUSD.`
          : "Balances: unreadable just now.";

  const pendingLines =
    pending.length === 0
      ? ["Pending: none."]
      : [
          `Pending ${pending.length} time-locked request(s):`,
          ...pending.map((row) => {
            const purpose = row.purpose ?? `${orderLabel(row.executionSelector)} request`;
            const when = row.releaseTime === "0" ? "no release time set" : `releases ${row.releaseTimeIso}`;
            return `- #${row.txId} ${purpose}, ${when} (${row.released ? "released" : "still held"}).`;
          }),
        ];

  const txLines = [
    allowed ? `Last allowed: ${allowed.txHash} (${allowed.link})` : "Last allowed: none recorded.",
    held ? `Last held: ${held.txHash} (${held.link})` : "Last held: none recorded.",
    rejected ? `Last rejected: ${rejected.txHash} (${rejected.link})` : "Last rejected: none recorded.",
  ];

  const text = [
    `Governed account ${data.account} on Sepolia (${addressLink(data.account)}).`,
    `Policy ${data.policy} (${addressLink(data.policy)}).`,
    "Rules:",
    ...rules.map((rule) => `- ${rule}`),
    `Owner: ${data.owner} (${addressLink(data.owner)})`,
    `Agent: ${data.agent} (${addressLink(data.agent)})`,
    `Broadcaster: ${data.broadcaster} (${addressLink(data.broadcaster)})`,
    balanceLine,
    ...pendingLines,
    ...txLines,
    ...(errors.length > 0 ? [`Partial: ${errors.length} live read(s) failed (${errors[0]}).`] : []),
  ].join("\n");

  return { text, json };
}
