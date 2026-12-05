import { createPublicClient, getAddress, http, isAddress, type Address } from "viem";
import { sepolia } from "viem/chains";
import { getEnsText, normalize } from "viem/ens";
import { defaultUniversalResolver, hooksNamespace } from "./defaults.js";
import type { EnsTextReader, HookStatusRecord } from "./types.js";

/** ENS text keys written by the Hook Watch keeper. */
export const TEXT_KEYS = {
  status: "hookwatch.status",
  clean: "hookwatch.clean",
  shortfalls: "hookwatch.shortfalls",
  worstGapBps: "hookwatch.worst-gap-bps",
  lastProof: "hookwatch.last-proof",
  agentContext: "agent-context",
} as const;

/** `<lowercase hook hex, no 0x>.hooks.hookwatch.eth`. */
export function hookEnsName(hook: string, namespace?: string): string {
  const label = String(hook).trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{40}$/.test(label)) throw new Error(`invalid hook address: ${hook}`);
  return `${label}.${normalize(hooksNamespace(namespace))}`;
}

/** Recover the hook address from a hook subname, or null. */
export function hookFromEnsName(name: string, namespace?: string): Address | null {
  const ns = normalize(hooksNamespace(namespace));
  const normalized = normalize(name);
  if (!normalized.endsWith(`.${ns}`)) return null;
  const label = normalized.slice(0, 40);
  return /^[0-9a-f]{40}$/.test(label) ? getAddress(`0x${label}`) : null;
}

/**
 * Read the five Hook Watch text records through the ENS Universal Resolver on
 * Sepolia. Failures return null (and are reported once through `warn`), so callers
 * fall back to the on-chain record.
 */
export function createEnsTextReader(opts: {
  rpcUrl?: string;
  universalResolver?: Address;
  warn?: (message: string) => void;
} = {}): EnsTextReader {
  const rpcUrl = opts.rpcUrl ?? process.env.ENS_RPC_URL ?? process.env.RPC_URL ?? "http://127.0.0.1:8547";
  const universalResolver = opts.universalResolver ?? defaultUniversalResolver();
  const warn = opts.warn ?? ((message: string) => console.warn(message));
  const client = createPublicClient({
    chain: { ...sepolia, rpcUrls: { default: { http: [rpcUrl] } } },
    transport: http(rpcUrl),
  });

  return async (name, key) => {
    try {
      return await getEnsText(client, { name, key, universalResolverAddress: universalResolver });
    } catch (error) {
      const detail = (error as Error)?.message?.split("\n")[0] ?? String(error);
      warn(`[ens] ${key} read failed for ${name}: ${detail}`);
      return null;
    }
  };
}

/** Parse text records into a status. Null when `hookwatch.status` is absent. */
export function textsToStatus(texts: Partial<Record<string, string | null>>): HookStatusRecord | null {
  const raw = texts[TEXT_KEYS.status];
  if (raw !== "clean" && raw !== "flagged") return null;
  return {
    status: raw,
    clean: intOrZero(texts[TEXT_KEYS.clean]),
    shortfalls: intOrZero(texts[TEXT_KEYS.shortfalls]),
    worstGapBps: intOrZero(texts[TEXT_KEYS.worstGapBps]),
    lastProof: intOrNull(texts[TEXT_KEYS.lastProof]),
  };
}

/** Read all Hook Watch records for `hook`. Null when the name has no status. */
export async function readEnsStatus(
  hook: string,
  read: EnsTextReader,
  namespace?: string,
): Promise<{ name: string; record: HookStatusRecord } | null> {
  const name = hookEnsName(hook, namespace);
  const [status, clean, shortfalls, worstGapBps, lastProof] = await Promise.all([
    read(name, TEXT_KEYS.status),
    read(name, TEXT_KEYS.clean),
    read(name, TEXT_KEYS.shortfalls),
    read(name, TEXT_KEYS.worstGapBps),
    read(name, TEXT_KEYS.lastProof),
  ]);
  const record = textsToStatus({
    [TEXT_KEYS.status]: status,
    [TEXT_KEYS.clean]: clean,
    [TEXT_KEYS.shortfalls]: shortfalls,
    [TEXT_KEYS.worstGapBps]: worstGapBps,
    [TEXT_KEYS.lastProof]: lastProof,
  });
  return record ? { name, record } : null;
}

/** Validate and checksum a hook address. */
export function normalizeHook(hook: string): Address {
  if (!isAddress(hook, { strict: false })) throw new Error(`invalid hook address: ${hook}`);
  return getAddress(hook);
}

function intOrZero(value: string | null | undefined): number {
  if (value == null || value.trim() === "") return 0;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : 0;
}

function intOrNull(value: string | null | undefined): number | null {
  if (value == null || value.trim() === "") return null;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : null;
}
