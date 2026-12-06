import type { Address } from "viem";
import {
  SEPOLIA_DEFAULTS,
  TEXT_KEYS,
  createEnsTextReader,
  hookEnsName,
  type EnsTextReader,
  type HookStatus,
} from "@hookwatch/sdk";

/**
 * A hook's reputation, read from the five `hookwatch.*` ENS text records.
 *
 * The records are served by `HookStatusResolver` on Sepolia, which computes them
 * live from `IHookWatch`; `hookwatch.status` is "flagged" after any shortfall,
 * "clean" only after at least one clean guarded swap, and "unknown" otherwise.
 */
export type HookReputation = {
  status: HookStatus;
  cleanTrades: number;
  shortfalls: number;
  worstGapBps: number;
  /** Newest shortfall proof id, or null when the hook has no proof. */
  lastProof: number | null;
};

/** A universal-resolver text read: `(name, key) => value`. Null means no answer. */
export type ReputationReader = EnsTextReader;

const KEYS = [
  TEXT_KEYS.status,
  TEXT_KEYS.clean,
  TEXT_KEYS.shortfalls,
  TEXT_KEYS.worstGapBps,
  TEXT_KEYS.lastProof,
] as const;

/** A shared Sepolia ENS reader pointed at a public RPC (or $ENS_RPC_URL / $RPC_URL). */
export function defaultReputationReader(): ReputationReader {
  return createEnsTextReader({
    rpcUrl: process.env.ENS_RPC_URL ?? process.env.RPC_URL ?? SEPOLIA_DEFAULTS.rpcUrl,
    warn: (message) => console.warn(`[hookwatch-mcp] ${message}`),
  });
}

/**
 * Read the five `hookwatch.*` text records for `<hex>.hooks.hookwatch.eth`.
 *
 * Returns null when any read fails or when the record is incomplete. A partial
 * answer is dangerous: if `shortfalls` failed but `clean` answered, a flagged hook
 * could look clean. The resolver always answers `status`, `clean`, `shortfalls` and
 * `worst-gap-bps` for a hook subname, so a missing one of those is a failed read.
 * `last-proof` is the only key allowed to be empty (a hook with no proof).
 *
 * An unresolved hook normally comes back as `status: "unknown"` with zero counts,
 * which is exactly what the resolver means by unknown.
 */
export async function readReputation(
  hook: Address | string,
  read: ReputationReader = defaultReputationReader(),
): Promise<HookReputation | null> {
  const name = hookEnsName(hook);
  const settled = await Promise.allSettled(KEYS.map((key) => read(name, key)));
  if (settled.some((entry) => entry.status === "rejected")) return null;
  const values = settled.map((entry) =>
    entry.status === "fulfilled" ? entry.value : null,
  );
  if (values.every((value) => isBlank(value))) return null;

  const [statusRaw, cleanRaw, shortfallsRaw, worstGapRaw, lastProofRaw] = values;
  // A hook record must answer all four status/count keys; a missing one means the
  // read failed part-way, which must not turn into a clean-looking verdict.
  if (isBlank(statusRaw) || isBlank(cleanRaw) || isBlank(shortfallsRaw) || isBlank(worstGapRaw)) {
    return null;
  }

  const cleanTrades = intOrZero(cleanRaw);
  const shortfalls = intOrZero(shortfallsRaw);
  const worstGapBps = intOrZero(worstGapRaw);
  const lastProof = intOrNull(lastProofRaw);
  const status = parseStatus(statusRaw, cleanTrades, shortfalls);
  return { status, cleanTrades, shortfalls, worstGapBps, lastProof };
}

function isBlank(value: string | null | undefined): boolean {
  return value == null || value.trim() === "";
}

/** The one-line summary agents see next to a hook. */
export function reputationSummary(reputation: HookReputation): string {
  const trades = reputation.cleanTrades === 1 ? "1 clean trade" : `${reputation.cleanTrades} clean trades`;
  const shortfalls =
    reputation.shortfalls === 1 ? "1 shortfall" : `${reputation.shortfalls} shortfalls`;
  return `ENS record: ${trades}, ${shortfalls}, worst gap ${reputation.worstGapBps} bps`;
}

function parseStatus(
  raw: string | null | undefined,
  cleanTrades: number,
  shortfalls: number,
): HookStatus {
  const value = raw?.trim().toLowerCase();
  if (value === "clean" || value === "flagged") return value;
  if (shortfalls > 0) return "flagged";
  if (cleanTrades > 0) return "clean";
  return "unknown";
}

function intOrZero(value: string | null | undefined): number {
  if (value == null || value.trim() === "") return 0;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function intOrNull(value: string | null | undefined): number | null {
  if (value == null || value.trim() === "") return null;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
