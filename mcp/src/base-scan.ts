import { readFileSync } from "node:fs";
import type { Address } from "viem";

/**
 * Base mainnet coverage, from `mcp/data/base-scan.json`.
 *
 * The file is a trimmed copy of `forensics/out/base-scan-wide.json` (which is
 * gitignored): per hook only `poolStatus`, `status` and `swapsChecked`, plus the
 * scan metadata. Every verdict here is a replay of a real trade against
 * `V4Quoter` at block-1 — information, not the on-chain `ShortfallProof`.
 */

export const BASE_CHAIN_ID = 8453;
export const BASE_CHAIN_LABEL = "Base (replay, not on-chain proof)";
export const BASE_EXPLORER = "https://basescan.org";

/** The exact caveat from docs/base-scan.md, with markdown emphasis removed. */
export const BASE_CAVEAT =
  "Information, not proof: every result comes from replaying a real trade against V4Quoter " +
  "at block-1, not from the on-chain ShortfallProof. A payout above the quote by more than the " +
  "0.1 bps tolerance is counted as could not be checked (\"quote did not reproduce\"), not clean.";

export type PoolStatus = "clean" | "shortfall" | "unknown";
export type BaseScanStatus = "clean" | "shortfall" | "unknown";

export type BaseScanHook = {
  hook: Address;
  /** Pool-level verdict: what the PoolManager itself paid. */
  poolStatus: PoolStatus;
  /** User-level verdict: what the final user received. */
  status: BaseScanStatus;
  swapsChecked: number;
};

export type BaseScanMeta = {
  chain: string;
  chainId: number;
  label: string;
  generatedAt: string;
  headline: string;
  blockRange: { from: number; to: number; blocks: number };
};

export type BaseScan = BaseScanMeta & { hooks: BaseScanHook[] };

let cached: { scan: BaseScan; byHook: Map<string, BaseScanHook> } | null = null;

/** Read and index the committed Base scan. Throws only if the data file is broken. */
export function baseScan(): { scan: BaseScan; byHook: Map<string, BaseScanHook> } {
  if (cached) return cached;
  const url = new URL("../data/base-scan.json", import.meta.url);
  const scan = JSON.parse(readFileSync(url, "utf8")) as BaseScan;
  const byHook = new Map<string, BaseScanHook>();
  for (const entry of scan.hooks) byHook.set(entry.hook.toLowerCase(), entry);
  cached = { scan, byHook };
  return cached;
}

/** The Base scan entry for a hook address, or null when it was never seen. */
export function lookupBaseHook(hook: string): BaseScanHook | null {
  try {
    return baseScan().byHook.get(String(hook).toLowerCase()) ?? null;
  } catch {
    return null;
  }
}

/** Scan metadata for the answer, without the per-hook table. */
export function baseScanMeta(): BaseScanMeta {
  const { scan } = baseScan();
  return {
    chain: scan.chain,
    chainId: scan.chainId,
    label: scan.label,
    generatedAt: scan.generatedAt,
    headline: scan.headline,
    blockRange: scan.blockRange,
  };
}

/** Map the scan's pool-level status onto Hook Radar's verdict words. */
export function baseVerdict(poolStatus: PoolStatus): "flagged" | "clean" | "unknown" {
  if (poolStatus === "shortfall") return "flagged";
  return poolStatus;
}
