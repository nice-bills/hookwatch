import type { Address } from "viem";
import type { ChainClient, HookRecordView } from "./types";

export type HookStatus = {
  hook: Address;
  /** True if any source says the hook has shorted a trader. */
  flagged: boolean;
  /** Where the verdict came from. */
  source: "ens" | "onchain" | "ens+onchain";
  ensName?: string;
  /** Raw `hookwatch.status` text record, when an ENS name is configured. */
  ensValue?: string;
  record: HookRecordView;
};

export type LookupHookStatus = (hook: Address) => Promise<HookStatus>;

/** (name, key) -> text record value, or null. Pluggable so tests need no network. */
export type EnsTextGetter = (name: string, key: string) => Promise<string | null>;

export const HOOKWATCH_ENS_TEXT_KEY = "hookwatch.status";

/**
 * Reads a free-form status string. Anything mentioning a shortfall/flag is a flag;
 * clean/honest/ok is clean; anything else is "no opinion" and falls back on chain.
 */
export function parseEnsStatus(value: string | null | undefined): boolean | null {
  if (!value) return null;
  const v = value.toLowerCase();
  if (/(flag|malic|bad|short|scam|guilty|unsafe|suspicious)/.test(v)) return true;
  if (/(clean|honest|\bok\b|good|safe|verified)/.test(v)) return false;
  return null;
}

export type HookStatusLookupOptions = {
  chain: ChainClient;
  /** Lower-cased hook address -> ENS name. */
  ensNames?: Record<string, string>;
  /** Omit to skip ENS and use only on-chain records. */
  getText?: EnsTextGetter;
};

/**
 * The traders' pluggable trust lookup:
 *  1. if the hook has an ENS name and a text getter, read `hookwatch.status`;
 *  2. always read the on-chain HookWatch record as the fallback;
 *  3. refuse if either source says flagged (a clean ENS record cannot override a
 *     shortfall that Hook Watch itself recorded).
 */
export function createHookStatusLookup(opts: HookStatusLookupOptions): LookupHookStatus {
  return async (hook: Address): Promise<HookStatus> => {
    const record = await opts.chain.record(hook);
    const chainFlagged = (await opts.chain.isFlagged(hook)) || record.shortfalls > 0n;
    const ensName = opts.ensNames?.[hook.toLowerCase()];

    let ensValue: string | undefined;
    let ensVerdict: boolean | null = null;
    if (ensName && opts.getText) {
      try {
        const text = await opts.getText(ensName, HOOKWATCH_ENS_TEXT_KEY);
        if (text) {
          ensValue = text;
          ensVerdict = parseEnsStatus(text);
        }
      } catch {
        // ENS is optional: an RPC hiccup must not block on-chain trust.
      }
    }

    if (ensVerdict !== null && chainFlagged) {
      return { hook, flagged: true, source: "ens+onchain", ensName, ensValue, record };
    }
    if (ensVerdict !== null) {
      return { hook, flagged: ensVerdict, source: "ens", ensName, ensValue, record };
    }
    return { hook, flagged: chainFlagged, source: "onchain", ensName, ensValue, record };
  };
}
