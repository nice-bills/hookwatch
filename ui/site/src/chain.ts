// Live Sepolia reads for the site, built on the Hook Radar SDK. Nothing here is hard-coded
// chain state: every number comes from the router, the ENS resolver or the router's events.
import {
  createPublicClient,
  fallback,
  getAddress,
  http,
  isAddress,
  parseAbiItem,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { sepolia } from "viem/chains";
import { getEnsAddress, getEnsText, normalize } from "viem/ens";
import { hookWatchAbi } from "../../../sdk/src/abi.ts";
import { SEPOLIA_DEFAULTS } from "../../../sdk/src/defaults.ts";
import { TEXT_KEYS, hookEnsName, hookFromEnsName, textsToStatus } from "../../../sdk/src/ens.ts";
import { mergeVerdict, readOnchainRecord } from "../../../sdk/src/check.ts";
import { getProof } from "../../../sdk/src/proofs.ts";
import type { HookStatus, ShortfallProof } from "../../../sdk/src/types.ts";

export const ROUTER: Address = SEPOLIA_DEFAULTS.hookWatch;
export const NAMESPACE = SEPOLIA_DEFAULTS.namespace;
export const UNIVERSAL_RESOLVER: Address = SEPOLIA_DEFAULTS.universalResolver;
/** Router deploy block (deployments/11155111.json). Event scans start here. */
export const DEPLOY_BLOCK = 12275381n;
export const ETHERSCAN = "https://sepolia.etherscan.io";

export const KNOWN = {
  planted: "0x191339C561F3cd9e05e71C235859467F3d544044" as Address,
  honest: "0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044" as Address,
};
const ZERO = "0x0000000000000000000000000000000000000000";

const RPCS = [
  // All three send CORS headers. drpc's free tier rejects getLogs over 100 blocks, so it is last.
  "https://ethereum-sepolia-rpc.publicnode.com",
  "https://sepolia.gateway.tenderly.co",
  "https://sepolia.drpc.org",
];

export const client: PublicClient = createPublicClient({
  chain: sepolia,
  transport: fallback(RPCS.map((u) => http(u, { timeout: 12_000, retryCount: 1 }))),
  batch: { multicall: false },
}) as PublicClient;

export type Lookup = {
  input: string;
  hook: Address;
  ensName: string;
  resolvedFrom?: string; // when the input was another ENS name
  status: HookStatus;
  ensStatus: string | null; // what ENS itself says (clean / flagged / unknown)
  cleanTrades: number;
  shortfalls: number;
  worstGapBps: number;
  lastProof: number | null;
  source: string;
  agentContext: string | null;
};

const HEX40 = /^(0x)?[0-9a-fA-F]{40}$/;

/** Turn the box's text into a hook address. Accepts 0x…, bare hex, a hook name, or any ENS name. */
export async function resolveInput(raw: string): Promise<{ hook: Address; resolvedFrom?: string }> {
  const input = raw.trim();
  if (!input) throw new Error("Type a hook address or an ENS name.");
  if (HEX40.test(input)) {
    const hex = input.startsWith("0x") ? input : `0x${input}`;
    if (!isAddress(hex, { strict: false })) throw new Error("That is not a valid address.");
    return { hook: getAddress(hex) };
  }
  if (!input.includes(".")) throw new Error("Use a 40-character hex address or a name ending in .eth.");
  let name: string;
  try {
    name = normalize(input);
  } catch {
    throw new Error("That name has characters ENS does not allow.");
  }
  const fromLabel = hookFromEnsName(name, NAMESPACE);
  if (fromLabel) return { hook: fromLabel };
  const addr = await getEnsAddress(client, { name, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(
    () => null,
  );
  if (!addr) throw new Error(`${name} does not resolve to an address on Sepolia.`);
  return { hook: getAddress(addr), resolvedFrom: name };
}

/** Read the hook's ENS records and its on-chain record, and merge them the way the SDK does. */
export async function lookup(raw: string): Promise<Lookup> {
  const { hook, resolvedFrom } = await resolveInput(raw);
  const ensName = hookEnsName(hook, NAMESPACE);
  const keys = [
    TEXT_KEYS.status,
    TEXT_KEYS.clean,
    TEXT_KEYS.shortfalls,
    TEXT_KEYS.worstGapBps,
    TEXT_KEYS.lastProof,
    TEXT_KEYS.agentContext,
  ] as const;
  const [texts, chain] = await Promise.all([
    Promise.all(
      keys.map((key) =>
        getEnsText(client, { name: ensName, key, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(
          () => null,
        ),
      ),
    ),
    readOnchainRecord(hook, client, ROUTER).catch(() => null),
  ]);
  const t = Object.fromEntries(keys.map((k, i) => [k, texts[i]])) as Record<string, string | null>;
  const ensRecord = textsToStatus(t);
  if (!ensRecord && !chain && t[TEXT_KEYS.status] == null) {
    throw new Error("Could not reach Sepolia. Try again in a moment.");
  }
  const merged = mergeVerdict({ ens: ensRecord ? { name: ensName, record: ensRecord } : null, chain });
  return {
    input: raw.trim(),
    hook,
    ensName,
    resolvedFrom,
    ensStatus: t[TEXT_KEYS.status] ?? null,
    agentContext: t[TEXT_KEYS.agentContext] ?? null,
    ...merged,
  };
}

export type Run = {
  tx: Hex;
  block: bigint;
  hook: Address;
  quoted: bigint;
  settled: bigint;
  clean: boolean;
  kind: "shortfall" | "clean-hook" | "no-hook";
};

const guardedSwapEvent = parseAbiItem(
  "event GuardedSwap(address indexed hook, bytes32 indexed poolId, address indexed trader, uint256 quoted, uint256 settled, bool clean)",
);

/** Every guarded swap through the router, newest first. */
export async function readRuns(): Promise<Run[]> {
  const head = await client.getBlockNumber();
  const STEP = 45_000n;
  const logs = [];
  for (let from = DEPLOY_BLOCK; from <= head; from += STEP) {
    const to = from + STEP - 1n > head ? head : from + STEP - 1n;
    logs.push(...(await client.getLogs({ address: ROUTER, event: guardedSwapEvent, fromBlock: from, toBlock: to })));
  }
  return logs
    .map((l) => {
      const hook = getAddress(l.args.hook!);
      const clean = l.args.clean!;
      return {
        tx: l.transactionHash!,
        block: l.blockNumber!,
        hook,
        quoted: l.args.quoted!,
        settled: l.args.settled!,
        clean,
        kind: (!clean ? "shortfall" : hook === ZERO ? "no-hook" : "clean-hook") as Run["kind"],
      };
    })
    .reverse();
}

export async function readProofCount(): Promise<number> {
  return Number(
    (await client.readContract({ address: ROUTER, abi: hookWatchAbi, functionName: "proofCount" })) as bigint,
  );
}

export async function readLatestProof(): Promise<ShortfallProof | null> {
  const n = await readProofCount();
  if (n === 0) return null;
  return getProof(n - 1, { publicClient: client, hookWatch: ROUTER });
}

/** One proof by id. The story section pins proof #4 so it matches the recorded AI replay. */
export function readProof(id: number): Promise<ShortfallProof> {
  return getProof(id, { publicClient: client, hookWatch: ROUTER });
}

export function readHead(): Promise<bigint> {
  return client.getBlockNumber();
}

export type BaseScan = {
  generatedAt: string;
  label: string;
  blockRange: { from: number; to: number; blocks: number };
  pool: { hooks: number; shortfall: number; clean: number; unknown: number; swaps: number };
  hooks: { hook: string; pool: string; user: string; swaps: number }[];
};

let baseScan: Promise<BaseScan> | null = null;
export function readBaseScan(): Promise<BaseScan> {
  baseScan ??= fetch("base-scan.json").then((r) => {
    if (!r.ok) throw new Error("base scan missing");
    return r.json();
  });
  return baseScan;
}

/** wei (18 decimals) → short decimal string with `sig` significant digits. */
export function fmtToken(wei: bigint, sig = 3): string {
  const n = Number(wei) / 1e18;
  if (n === 0) return "0";
  const digits = Math.max(0, sig - 1 - Math.floor(Math.log10(Math.abs(n))));
  return n.toFixed(Math.min(digits, 18));
}

export function gapPercent(quoted: bigint, settled: bigint): number {
  if (quoted === 0n) return 0;
  return Number(((quoted - settled) * 100_000n) / quoted) / 1000;
}

export const short = (s: string, a = 6, b = 4) => (s.length <= a + b + 1 ? s : `${s.slice(0, a)}…${s.slice(-b)}`);

/** One ENS text record, read through the Universal Resolver (null when unset or unreachable). */
export function readText(name: string, key: string): Promise<string | null> {
  return getEnsText(client, { name, key, universalResolverAddress: UNIVERSAL_RESOLVER }).catch(() => null);
}
