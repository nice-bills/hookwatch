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
import { erc20Abi, hookWatchAbi, Mode, v4QuoterAbi } from "./abi";
import {
  ShortfallError,
  type ChainClient,
  type GuardedSwapArgs,
  type GuardedSwapResult,
  type HookRecordView,
  type PoolKey,
  type ShortfallProofView,
} from "./types";

const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1"]);
/** Anvil's default key #0. Public, test-only, and only accepted against a local RPC. */
const ANVIL_KEY_0: Hex = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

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
    current = current.cause;
  }
  return null;
}

export type CreateViemChainOptions = {
  /** Must be a local URL: no public RPC, no real funds. */
  rpcUrl: string;
  hookWatch: Address;
  quoter: Address;
  chainId: number;
  /** Defaults to anvil key #0. */
  privateKey?: string;
};

/**
 * Real client for the deploy lane's local anvil fork. Refuses any non-local RPC and
 * uses anvil's public test key unless one is supplied, so this lane never touches a
 * funded key or a public network.
 */
export async function createViemChain(options: CreateViemChainOptions): Promise<ChainClient> {
  const url = new URL(options.rpcUrl);
  if (!LOCAL_HOSTNAMES.has(url.hostname)) {
    throw new Error(
      `Refusing non-local RPC ${options.rpcUrl}. Agents only run against anvil (127.0.0.1).`,
    );
  }

  const account = privateKeyToAccount((options.privateKey ?? ANVIL_KEY_0) as Hex);
  const transport = http(options.rpcUrl);
  const publicClient = createPublicClient({ chain: sepolia, transport });
  const walletClient = createWalletClient({ account, chain: sepolia, transport });

  const actualChainId = await publicClient.getChainId();
  if (actualChainId !== options.chainId) {
    throw new Error(`RPC chainId ${actualChainId}, deployment expects ${options.chainId}`);
  }
  const code = await publicClient.getCode({ address: options.hookWatch });
  if (!code || code === "0x") {
    throw new Error(`No HookWatch code at ${options.hookWatch}; run the deploy lane first`);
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
      await publicClient.waitForTransactionReceipt({ hash });
    },
  };
}
