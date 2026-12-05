import { getAddress, type Address, type Hex } from "viem";
import { normalize } from "viem/ens";
import {
  SEPOLIA_CHAIN_ID,
  SEPOLIA_DEFAULTS,
  checkHook,
  createRpcClient,
  defaultHookWatch,
  getProof,
  hookEnsName,
  hookFromEnsName,
  hooksNamespace,
  hookWatchAbi,
  listProofs,
  type HookCheck,
  type ShortfallProof,
} from "@hookwatch/sdk";

/** Error caused by bad user input, not by the RPC. Rendered without a stack. */
export class UserInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserInputError";
  }
}

const EXPLORER = "https://sepolia.etherscan.io";
const RPC_TIMEOUT_MS = Number(process.env.MCP_RPC_TIMEOUT_MS ?? 20_000);

export type LatestProof = {
  id: number;
  txHash: Hex | null;
  txUrl: string | null;
  blockNumber: number;
  blockUrl: string;
  quoted: string;
  settled: string;
  paidPct: string;
  gapBps: number;
  gapPct: string;
};

export type HookVerdict = {
  hook: Address;
  ensName: string;
  verdict: HookCheck["status"];
  meaning: string;
  advice: string;
  chainId: number;
  cleanTrades: number;
  shortfalls: number;
  worstGapBps: number;
  source: HookCheck["source"];
  latestProof: LatestProof | null;
  links: { ens: string; hook: string; router: string };
};

/** Accept a 0x address or a `<hex>.hooks.hookwatch.eth` name. */
export function resolveHookInput(input: string): { address: Address; ensName: string } {
  const raw = String(input ?? "").trim();
  if (raw === "") throw new UserInputError("Pass a hook address (0x…) or a Hook Radar ENS name.");

  if (/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    const address = getAddress(raw);
    return { address, ensName: hookEnsName(address) };
  }

  if (raw.toLowerCase().endsWith(".eth")) {
    let name: string;
    try {
      name = normalize(raw);
    } catch {
      throw new UserInputError(`"${input}" is not a valid ENS name.`);
    }
    let fromName: Address | null = null;
    try {
      fromName = hookFromEnsName(name);
    } catch {
      fromName = null;
    }
    if (!fromName) {
      throw new UserInputError(
        `"${input}" is not a Hook Radar hook name. Hook names look like ` +
          `<40-hex-hook-address>.${SEPOLIA_DEFAULTS.namespace}, e.g. ` +
          `191339c561f3cd9e05e71c235859467f3d544044.${SEPOLIA_DEFAULTS.namespace}.`,
      );
    }
    return { address: fromName, ensName: hookEnsName(fromName) };
  }

  if (raw.startsWith("0x")) {
    throw new UserInputError(
      `"${input}" is not a valid address: expected 0x followed by 40 hex characters.`,
    );
  }
  throw new UserInputError(
    `"${input}" is neither an address nor an ENS name. Pass 0x… (20 bytes) or ` +
      `<hex>.${SEPOLIA_DEFAULTS.namespace}.`,
  );
}

async function withTimeout<T>(label: string, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${Math.round(RPC_TIMEOUT_MS / 1000)}s`)),
      RPC_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Tx hash that recorded `proofId`, read from the ShortfallRecorded log. Best effort. */
async function proofTxHash(proofId: number, blockNumber: number): Promise<Hex | null> {
  try {
    const client = createRpcClient();
    const logs = await withTimeout(
      "Etherscan log lookup",
      client.getLogs({
        address: defaultHookWatch(),
        abi: hookWatchAbi,
        eventName: "ShortfallRecorded",
        args: { proofId: BigInt(proofId) },
        fromBlock: BigInt(blockNumber),
        toBlock: BigInt(blockNumber),
      } as never),
    );
    const tx = (logs as unknown as { transactionHash?: Hex }[])[0]?.transactionHash;
    return tx ?? null;
  } catch {
    return null;
  }
}

/** part/whole as a percentage with 2 decimals, e.g. 82.01. */
function pct(part: bigint, whole: bigint): string {
  if (whole === 0n) return "n/a";
  return (Number((part * 10_000n) / whole) / 100).toFixed(2);
}

function toLatestProof(proof: ShortfallProof, txHash: Hex | null): LatestProof {
  return {
    id: proof.proofId,
    txHash,
    txUrl: txHash ? `${EXPLORER}/tx/${txHash}` : null,
    blockNumber: proof.blockNumber,
    blockUrl: `${EXPLORER}/block/${proof.blockNumber}`,
    quoted: proof.quoted.toString(),
    settled: proof.settled.toString(),
    paidPct: pct(proof.settled, proof.quoted),
    gapBps: proof.gapBps,
    gapPct: (proof.gapBps / 100).toFixed(2),
  };
}

const MEANING: Record<HookCheck["status"], string> = {
  flagged:
    "Hook Radar proved on-chain that this hook settled a swap for less than its own quote at the same state.",
  clean:
    "Every swap Hook Radar has guarded through this hook paid at least its own quote.",
  unknown:
    "Hook Radar has no record for this hook, so nothing is proven either way.",
};

const ADVICE: Record<HookCheck["status"], string> = {
  flagged: "Do not swap through this hook.",
  clean:
    "No shortfall on record. That is history, not a guarantee: a clean hook can still misbehave later.",
  unknown:
    "No evidence either way. Treat it as unverified and prefer a hook with a record, or avoid it.",
};

/** Tool 1: verdict for one hook. */
export async function checkHookTool(hookInput: string): Promise<{
  text: string;
  json: HookVerdict;
}> {
  const { address, ensName } = resolveHookInput(hookInput);

  let check: HookCheck;
  try {
    check = await withTimeout(
      `Reading Hook Radar record for ${address}`,
      checkHook(address, { namespace: hooksNamespace() }),
    );
  } catch (error) {
    throw new Error(`Could not read the Hook Radar record for ${address}: ${firstLine(error)}`);
  }

  let latest: LatestProof | null = null;
  if (check.status === "flagged" && check.lastProof != null) {
    try {
      const proof = await withTimeout(
        `Reading proof #${check.lastProof}`,
        getProof(check.lastProof),
      );
      latest = toLatestProof(proof, await proofTxHash(proof.proofId, proof.blockNumber));
    } catch (error) {
      console.warn(`[hookwatch-mcp] proof ${check.lastProof} unreadable: ${firstLine(error)}`);
    }
  }

  const json: HookVerdict = {
    hook: address,
    ensName,
    verdict: check.status,
    meaning: MEANING[check.status],
    advice: ADVICE[check.status],
    chainId: SEPOLIA_CHAIN_ID,
    cleanTrades: check.cleanTrades,
    shortfalls: check.shortfalls,
    worstGapBps: check.worstGapBps,
    source: check.source,
    latestProof: latest,
    links: {
      ens: `https://sepolia.app.ens.domains/${ensName}`,
      hook: `${EXPLORER}/address/${address}`,
      router: `${EXPLORER}/address/${defaultHookWatch()}`,
    },
  };

  const heading = `${check.status.toUpperCase()}: ${short(address)} (${ensName})`;
  const colorLine = MEANING[check.status];
  const recordLine =
    `Record: ${check.cleanTrades} clean guarded trade(s), ${check.shortfalls} shortfall(s), ` +
    `worst gap ${(check.worstGapBps / 100).toFixed(2)}%.`;
  const proofLine = latest
    ? `Latest proof #${latest.id}: paid ${latest.paidPct}% of its own quote ` +
      `(${latest.gapPct}% short) in block ${latest.blockNumber}` +
      (latest.txUrl ? `, tx ${latest.txUrl}` : `, ${latest.blockUrl}`) +
      "."
    : check.status === "flagged"
      ? "A shortfall is on record, but its proof could not be read just now."
      : "No shortfall proof on record.";

  return {
    text: [heading, colorLine, proofLine, recordLine, `Advice: ${ADVICE[check.status]}`].join("\n"),
    json,
  };
}

/** Tool 3: one proof by id. */
export async function getProofTool(id: number): Promise<{
  text: string;
  json: Record<string, unknown>;
}> {
  if (!Number.isInteger(id) || id < 0) {
    throw new UserInputError("Proof id must be a whole number, 0 or greater.");
  }
  let proof: ShortfallProof;
  try {
    proof = await withTimeout(`Reading proof #${id}`, getProof(id));
  } catch (error) {
    throw new Error(
      `Could not read proof #${id} on Sepolia: ${firstLine(error)}. ` +
        `If it is past the latest id, use recent_proofs to see the newest proofs.`,
    );
  }
  const txHash = await proofTxHash(proof.proofId, proof.blockNumber);
  const latest = toLatestProof(proof, txHash);
  const json = {
    ...latest,
    hook: proof.hook,
    poolId: proof.poolId,
    trader: proof.trader,
    zeroForOne: proof.zeroForOne,
    amountIn: proof.amountIn.toString(),
    chainId: SEPOLIA_CHAIN_ID,
    links: {
      hook: `${EXPLORER}/address/${proof.hook}`,
      trader: `${EXPLORER}/address/${proof.trader}`,
      router: `${EXPLORER}/address/${defaultHookWatch()}`,
    },
  };
  const text = [
    `ShortfallProof #${proof.proofId}: hook ${proof.hook} paid ${latest.paidPct}% of its own V4Quoter quote ` +
      `(${latest.gapPct}% short, ${proof.gapBps} bps).`,
    `Quoted ${latest.quoted}, settled ${latest.settled} (raw token units). Pool ${proof.poolId}, ` +
      `trader ${proof.trader}, block ${proof.blockNumber}.`,
    latest.txUrl ? `Transaction: ${latest.txUrl}` : `Block: ${latest.blockUrl}`,
  ].join("\n");
  return { text, json };
}

/** Tool 4: latest proofs, newest first. */
export async function recentProofsTool(limit: number): Promise<{
  text: string;
  json: Record<string, unknown>;
}> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw new UserInputError("limit must be a whole number from 1 to 20.");
  }
  let proofs: ShortfallProof[];
  try {
    proofs = await withTimeout("Listing proofs", listProofs());
  } catch (error) {
    throw new Error(`Could not read Hook Radar proofs from Sepolia: ${firstLine(error)}`);
  }
  const newest = [...proofs].reverse().slice(0, limit);
  const items = newest.map((proof) => ({
    id: proof.proofId,
    hook: proof.hook,
    gapBps: proof.gapBps,
    gapPct: (proof.gapBps / 100).toFixed(2),
    paidPct: pct(proof.settled, proof.quoted),
    blockNumber: proof.blockNumber,
    blockUrl: `${EXPLORER}/block/${proof.blockNumber}`,
    links: { hook: `${EXPLORER}/address/${proof.hook}` },
  }));
  const json = {
    chainId: SEPOLIA_CHAIN_ID,
    totalProofs: proofs.length,
    returned: items.length,
    proofs: items,
  };
  const text =
    items.length === 0
      ? "Hook Radar has no shortfall proofs yet."
      : [
          `${proofs.length} proof(s) on Sepolia, newest ${items.length}:`,
          ...items.map(
            (p) =>
              `#${p.id} ${short(p.hook)} — ${p.gapPct}% short (paid ${p.paidPct}% of quote), block ${p.blockNumber}`,
          ),
        ].join("\n");
  return { text, json };
}

/** Tool 5: what this server is, how the verdict works, and its limits. */
export function aboutTool(): { text: string; json: Record<string, unknown> } {
  const json = {
    name: "Hook Radar",
    chain: "Ethereum Sepolia (11155111)",
    router: defaultHookWatch(),
    ensNamespace: hooksNamespace(),
    verdicts: ["flagged", "clean", "unknown"],
    how: "Hook Radar quotes a swap through the hook with Uniswap v4's V4Quoter, executes it through the hook at the same state, and compares settled output to the quote in the same transaction. A shortfall becomes a ShortfallProof. flagged = at least one recorded shortfall; clean = guarded trades observed and none short; unknown = no record.",
    limits: [
      "Sepolia testnet only; there is no mainnet deployment.",
      "A clean verdict means the trades Hook Radar observed were clean. It is not a guarantee about future swaps or unseen code paths.",
      "unknown is not a clean bill of health.",
      "check_pool(poolId) is not supported: Hook Radar has no on-chain poolId→hook registry. Pass the hook address.",
      "Read-only: no keys, no writes, public Sepolia RPCs.",
    ],
    tools: ["check_hook", "get_proof", "recent_proofs", "about"],
    prompts: ["before_swap"],
    links: {
      router: `${EXPLORER}/address/${defaultHookWatch()}`,
      ens: "https://sepolia.app.ens.domains/hookwatch.eth",
    },
  };
  const text = [
    "Hook Radar checks whether a Uniswap v4 hook pays out what it quotes. It quotes through the hook with V4Quoter, runs the swap at the same state, and compares settled output to the quote in one transaction; a gap is recorded as an on-chain shortfall proof.",
    "Verdicts: flagged = at least one proven shortfall (do not swap through it); clean = guarded trades were clean (history, not a guarantee); unknown = no evidence either way.",
    "Limits: Ethereum Sepolia only. Read-only. Pool ids cannot be resolved to hooks here, so pass the hook address.",
    `Router ${defaultHookWatch()}, ENS namespace ${hooksNamespace()}.`,
  ].join("\n");
  return { text, json };
}

export function short(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

export function firstLine(error: unknown): string {
  const message = (error as Error)?.message ?? String(error);
  return message.split("\n")[0] ?? message;
}
