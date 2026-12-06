/**
 * `governed/deployment.sepolia.json`: the one file the scripts read and write, so setup is
 * idempotent and the other scripts (and the MCP server, and the site) do not have to be told
 * addresses by hand. It holds addresses, ids and transaction hashes — never a key.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Address, Hex } from "viem";
import type { PoolKey } from "./config.js";

export type HeldRequest = {
  txId: string;
  txHash: Hex;
  purpose: string;
  createdAt: string;
  resolved?: "approved" | "cancelled";
};

export type DeploymentRecord = {
  version: 1;
  chainId: number;
  network: string;
  explorer: string;
  createdAt: string;
  updatedAt: string;
  account?: Address;
  owner?: Address;
  agent?: Address;
  broadcaster?: Address;
  policy?: Address;
  router?: Address;
  timeLockPeriodSec?: string;
  factory?: Address;
  implementation?: Address;
  routineCap?: string;
  tokens?: { hwETH: Address; hwUSD: Address };
  pools?: {
    noHook: { key: PoolKey; poolId: Hex };
    flaggedHook: { key: PoolKey; poolId: Hex };
  };
  roles?: { HOOKRADAR_AGENT?: Hex };
  selectors?: Record<string, Hex>;
  operationTypes?: Record<string, Hex>;
  transactions?: Record<string, Hex[]>;
  heldRequests?: HeldRequest[];
  [key: string]: unknown;
};

export function emptyRecord(chainId: number, explorer: string): DeploymentRecord {
  const now = new Date().toISOString();
  return {
    version: 1,
    chainId,
    network: "sepolia",
    explorer,
    createdAt: now,
    updatedAt: now,
    transactions: {},
    heldRequests: [],
  };
}

/** Missing file is not an error: setup creates it. A corrupt file is. */
export function readRecord(path: string): DeploymentRecord | null {
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, "utf8")) as DeploymentRecord;
  if (raw.version !== 1) throw new Error(`${path}: unsupported record version ${String(raw.version)}`);
  return raw;
}

export function writeRecord(path: string, record: DeploymentRecord): void {
  record.updatedAt = new Date().toISOString();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

/** Merge a patch into the existing record (or a fresh one) and save it. */
export function updateRecord(
  path: string,
  chainId: number,
  explorer: string,
  patch: Partial<DeploymentRecord>,
): DeploymentRecord {
  const current = readRecord(path) ?? emptyRecord(chainId, explorer);
  const next: DeploymentRecord = {
    ...current,
    ...patch,
    transactions: { ...current.transactions, ...patch.transactions },
    heldRequests: patch.heldRequests ?? current.heldRequests,
    updatedAt: new Date().toISOString(),
  };
  writeRecord(path, next);
  return next;
}

/** Append one transaction hash under a label, keeping both the record and the console honest. */
export function appendTx(record: DeploymentRecord, label: string, hash: Hex): void {
  const transactions = record.transactions ?? {};
  transactions[label] = [...(transactions[label] ?? []), hash];
  record.transactions = transactions;
}

/** Add a held request without duplicating an existing txId. */
export function rememberHeldRequest(record: DeploymentRecord, request: HeldRequest): void {
  const held = record.heldRequests ?? [];
  if (held.some((row) => row.txId === request.txId)) return;
  record.heldRequests = [...held, request];
}

/** Mark a held request as resolved (approved or cancelled) without losing its history. */
export function resolveHeldRequest(record: DeploymentRecord, txId: string, how: "approved" | "cancelled"): void {
  const held = record.heldRequests ?? [];
  record.heldRequests = held.map((row) => (row.txId === txId ? { ...row, resolved: how } : row));
}
