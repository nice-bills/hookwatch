import { readFileSync } from "node:fs";
import {
  createPublicClient,
  createWalletClient,
  http,
  maxUint256,
  parseEventLogs,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { erc20Abi, hookWatchAbi, Mode, testTokenAbi, v4QuoterAbi } from "./abi";
import {
  ShortfallError,
  type ChainClient,
  type GuardedSwapArgs,
  type GuardedSwapResult,
  type HookRecordView,
  type PoolKey,
  type ShortfallProofView,
} from "./types";
import { sepoliaTxLink } from "./util";

const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1"]);
/** Anvil's default key #0. Public, test-only, and only accepted against a local RPC. */
const ANVIL_KEY_0: Hex = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

/** Live mode is Sepolia only. Ethereum mainnet is refused in every mode. */
export const SEPOLIA_CHAIN_ID = 11155111;
export const MAINNET_CHAIN_ID = 1;

export type TxKind = "approve" | "swap" | "mint";

export type TxNotice = {
  hash: Hex;
  /** https://sepolia.etherscan.io/tx/<hash> */
  link: string;
  kind: TxKind;
};

type Revert = { name?: string; args?: readonly unknown[] };

function findRevert(error: unknown): Revert | null {
  let current: any = error;
  const seen = new Set<unknown>();
  while (current && !seen.has(current)) {
    seen.add(current);
    const data = current?.data;
    if (data && typeof data === "object" && typeof data.errorName === "string") {
      return { name: data.errorName, args: data.args };
    }
    if (typeof current?.message === "string" && current.message.includes("Shortfall")) {
      return { name: "Shortfall" };
    }
    current = current?.cause;
  }
  return null;
}

/**
 * Chain policy, separated from the network so it can be tested without an RPC:
 *  - chainId 1 (Ethereum mainnet) is refused always;
 *  - live mode accepts Sepolia (11155111) only, local or public RPC;
 *  - the local anvil mode accepts a local fork of the deployment's chain.
 */
export function assertChainAllowed(
  actualChainId: number,
  opts: { live: boolean; expectedChainId: number },
): void {
  if (actualChainId === MAINNET_CHAIN_ID) {
    throw new Error("Refusing chainId 1 (Ethereum mainnet): these agents never touch mainnet.");
  }
  if (opts.live) {
    if (opts.expectedChainId !== SEPOLIA_CHAIN_ID) {
      throw new Error(
        `Live mode requires a Sepolia deployment (chainId ${SEPOLIA_CHAIN_ID}); deployment says ${opts.expectedChainId}.`,
      );
    }
    if (actualChainId !== SEPOLIA_CHAIN_ID) {
      throw new Error(
        `Live mode only runs on Sepolia (chainId ${SEPOLIA_CHAIN_ID}); RPC reports ${actualChainId}.`,
      );
    }
    return;
  }
  if (actualChainId !== opts.expectedChainId) {
    throw new Error(`RPC chainId ${actualChainId}, deployment expects ${opts.expectedChainId}`);
  }
}

/**
 * Reads the live-mode key from the file named by HOOKWATCH_KEY_FILE. The value is only
 * ever handed to viem; it is never logged, echoed or written anywhere.
 */
export function readPrivateKeyFile(path: string | undefined): Hex {
  if (!path) {
    throw new Error(
      "Live mode needs HOOKWATCH_KEY_FILE set to a file holding a 32-byte hex private key.",
    );
  }
  let contents: string;
  try {
    contents = readFileSync(path, "utf8").trim();
  } catch {
    throw new Error(`Cannot read HOOKWATCH_KEY_FILE at ${path}`);
  }
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(contents)) {
    throw new Error(`HOOKWATCH_KEY_FILE at ${path} is not a 32-byte hex private key`);
  }
  return (contents.startsWith("0x") ? contents : `0x${contents}`) as Hex;
}

export type CreateViemChainOptions = {
  /** Local by default (no public RPC, no real funds); any Sepolia RPC with live: true. */
  rpcUrl: string;
  hookWatch: Address;
  quoter: Address;
  chainId: number;
  /** Defaults to anvil key #0. Ignored in live mode. */
  privateKey?: string;
  /** Live mode: Sepolia only, wallet from this key file (HOOKWATCH_KEY_FILE). */
  live?: boolean;
  privateKeyFile?: string;
  /** Called as soon as each transaction hash exists, before waiting for its receipt. */
  onTx?: (tx: TxNotice) => void;
};

/**
 * Real client for the deploy lane's deployment. Without `live` it refuses any non-local
 * RPC and uses anvil's public test key, so an ordinary run never touches a funded key or
 * a public network. With `live` it accepts Sepolia (chainId 11155111) only, takes the
 * wallet from HOOKWATCH_KEY_FILE, and refuses Ethereum mainnet outright.
 */
export async function createViemChain(options: CreateViemChainOptions): Promise<ChainClient> {
  const live = options.live === true;
  let url: URL;
  try {
    url = new URL(options.rpcUrl);
  } catch {
    throw new Error(`Invalid RPC URL ${options.rpcUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Unsupported RPC protocol ${url.protocol}; use http(s)`);
  }
  if (!live && !LOCAL_HOSTNAMES.has(url.hostname)) {
    throw new Error(
      `Refusing non-local RPC ${options.rpcUrl}. Agents only run against anvil (127.0.0.1) unless --live is set.`,
    );
  }
  // Fail before any network call when the live prerequisites are missing.
  if (live) {
    if (options.chainId !== SEPOLIA_CHAIN_ID) {
      throw new Error(
        `Live mode requires a Sepolia deployment (chainId ${SEPOLIA_CHAIN_ID}); deployment says ${options.chainId}.`,
      );
    }
    if (!options.privateKeyFile) {
      throw new Error(
        "Live mode needs HOOKWATCH_KEY_FILE set to a file holding a 32-byte hex private key.",
      );
    }
  }

  const transport = http(options.rpcUrl);
  const publicClient = createPublicClient({ chain: sepolia, transport });
  const actualChainId = await publicClient.getChainId();
  assertChainAllowed(actualChainId, { live, expectedChainId: options.chainId });

  // Read the key only after the chain check: a wrong chain never even opens the file.
  const privateKey = live
    ? readPrivateKeyFile(options.privateKeyFile)
    : ((options.privateKey ?? ANVIL_KEY_0) as Hex);
  const account = privateKeyToAccount(privateKey);
  const walletClient = createWalletClient({ account, chain: sepolia, transport });

  const notifyTx = (kind: TxKind, hash: Hex) => {
    options.onTx?.({ hash, link: sepoliaTxLink(hash), kind });
  };

  const code = await publicClient.getCode({ address: options.hookWatch });
  if (!code || code === "0x") {
    throw new Error(`No Hook Radar code at ${options.hookWatch}; run the deploy lane first`);
  }

  return {
    kind: "viem",
    hookWatch: options.hookWatch,
    account: () => account.address,

    async record(hook: Address): Promise<HookRecordView> {
      const result = (await publicClient.readContract({
        address: options.hookWatch,
        abi: hookWatchAbi,
        functionName: "record",
        args: [hook],
      })) as unknown as HookRecordView;
      return {
        cleanTrades: result.cleanTrades,
        shortfalls: result.shortfalls,
        worstGapBps: result.worstGapBps,
        lastShortfallBlock: result.lastShortfallBlock,
      };
    },

    async isFlagged(hook: Address): Promise<boolean> {
      return (await publicClient.readContract({
        address: options.hookWatch,
        abi: hookWatchAbi,
        functionName: "isFlagged",
        args: [hook],
      })) as boolean;
    },

    async proof(id: bigint): Promise<ShortfallProofView> {
      const result = (await publicClient.readContract({
        address: options.hookWatch,
        abi: hookWatchAbi,
        functionName: "proof",
        args: [id],
      })) as unknown as Omit<ShortfallProofView, "proofId">;
      return { ...result, proofId: id };
    },

    async proofCount(): Promise<bigint> {
      return (await publicClient.readContract({
        address: options.hookWatch,
        abi: hookWatchAbi,
        functionName: "proofCount",
      })) as bigint;
    },

    async hooksSeen(): Promise<Address[]> {
      return (await publicClient.readContract({
        address: options.hookWatch,
        abi: hookWatchAbi,
        functionName: "hooksSeen",
      })) as Address[];
    },

    async quote(key: PoolKey, zeroForOne: boolean, amountIn: bigint, hookData?: Hex): Promise<bigint> {
      const [amountOut] = (await publicClient.readContract({
        address: options.quoter,
        abi: v4QuoterAbi,
        functionName: "quoteExactInputSingle",
        args: [
          {
            poolKey: key,
            zeroForOne,
            exactAmount: amountIn,
            hookData: hookData ?? "0x",
          },
        ],
      })) as unknown as readonly [bigint, bigint];
      return amountOut;
    },

    async guardedSwap(args: GuardedSwapArgs): Promise<GuardedSwapResult> {
      try {
        const simulation = await publicClient.simulateContract({
          address: options.hookWatch,
          abi: hookWatchAbi,
          functionName: "guardedSwap",
          args: [
            args.key,
            args.zeroForOne,
            args.amountIn,
            args.minOut,
            Mode[args.mode],
            args.hookData ?? "0x",
          ],
          account,
        });
        const txHash = await walletClient.writeContract(simulation.request);
        // Print the hash immediately: the receipt can still revert or time out.
        notifyTx("swap", txHash);
        const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
        // The verdict must come from the receipt: the contract's own quoted/settled
        // and clean flag. A separate off-chain quote could disagree on a live chain,
        // and proofCount()-1 may belong to somebody else's swap.
        const swaps = parseEventLogs({
          abi: hookWatchAbi,
          logs: receipt.logs,
          eventName: "GuardedSwap",
        });
        if (swaps.length === 0) {
          throw new Error(`tx ${txHash} has no GuardedSwap event; cannot read the verdict`);
        }
        const events = parseEventLogs({
          abi: hookWatchAbi,
          logs: receipt.logs,
          eventName: "ShortfallRecorded",
        });
        return {
          quoted: swaps[0].args.quoted as bigint,
          settled: swaps[0].args.settled as bigint,
          clean: swaps[0].args.clean as boolean,
          txHash,
          proofId: events.length > 0 ? (events[0].args.proofId as bigint) : undefined,
        };
      } catch (error) {
        const revert = findRevert(error);
        if (revert?.name === "Shortfall" && revert.args && revert.args.length >= 3) {
          throw new ShortfallError(
            revert.args[0] as Address,
            revert.args[1] as bigint,
            revert.args[2] as bigint,
          );
        }
        throw error;
      }
    },

    async balanceOf(token: Address, owner: Address): Promise<bigint> {
      return (await publicClient.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [owner],
      })) as bigint;
    },

    async ensureApproval(token: Address, spender: Address, amount: bigint): Promise<void> {
      const allowance = (await publicClient.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account.address, spender],
      })) as bigint;
      if (allowance >= amount) return;
      const hash = await walletClient.writeContract({
        address: token,
        abi: erc20Abi,
        functionName: "approve",
        args: [spender, maxUint256],
      });
      notifyTx("approve", hash);
      await publicClient.waitForTransactionReceipt({ hash });
      // Load-balanced public RPCs can answer the next call from a node that has not seen the
      // approval yet, so wait until the allowance is visible before swapping.
      for (let i = 0; i < 10; i++) {
        const seen = (await publicClient.readContract({
          address: token,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account.address, spender],
        })) as bigint;
        if (seen >= amount) return;
        await new Promise((r) => setTimeout(r, 1500));
      }
    },

    async mintTestToken(token: Address, to: Address, amount: bigint): Promise<void> {
      const hash = await walletClient.writeContract({
        address: token,
        abi: testTokenAbi,
        functionName: "mint",
        args: [to, amount],
      });
      notifyTx("mint", hash);
      await publicClient.waitForTransactionReceipt({ hash });
    },
  };
}
