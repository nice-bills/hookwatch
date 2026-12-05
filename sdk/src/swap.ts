import {
  createPublicClient,
  parseEventLogs,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";
import { erc20Abi, hookWatchAbi, Mode, v4QuoterAbi } from "./abi.js";
import { SEPOLIA_CHAIN_ID, defaultHookWatch, defaultQuoter, defaultRpcUrl } from "./defaults.js";
import { createRpcClient } from "./check.js";
import { ShortfallError, type GuardedSwapOptions, type GuardedSwapOutcome, type PoolKey, type SwapMode } from "./types.js";

/** Local anvil with no --chain-id uses 31337. It is still test-only. */
export const LOCAL_ANVIL_CHAIN_ID = 31337;

/** Only Sepolia and local anvil chains can be written to. Mainnet is refused outright. */
export function assertWritableChain(chainId: number): void {
  if (chainId === 1) {
    throw new Error(
      "Hook Radar refuses chainId 1 (Ethereum mainnet). The SDK only writes to Sepolia (11155111) or a local anvil chain.",
    );
  }
  if (chainId !== SEPOLIA_CHAIN_ID && chainId !== LOCAL_ANVIL_CHAIN_ID) {
    throw new Error(
      `Hook Radar only writes to chainId ${SEPOLIA_CHAIN_ID} (Sepolia) or ${LOCAL_ANVIL_CHAIN_ID} (local anvil); got ${chainId}`,
    );
  }
}

/** "Protect" | "protect" | undefined -> uint8 mode. Undefined means Protect. */
export function modeToUint(mode: SwapMode | "Protect" | "Report" = "protect"): number {
  return String(mode).toLowerCase() === "report" ? Mode.Report : Mode.Protect;
}

export function inputCurrency(key: PoolKey, zeroForOne: boolean): Address {
  return zeroForOne ? key.currency0 : key.currency1;
}

export function outputCurrency(key: PoolKey, zeroForOne: boolean): Address {
  return zeroForOne ? key.currency1 : key.currency0;
}

/** Read the canonical v4 Quoter at the current state, without sending a transaction. */
export async function quoteGuardedSwap(opts: {
  key: PoolKey;
  zeroForOne: boolean;
  amountIn: bigint;
  hookData?: Hex;
  quoter?: Address;
  rpcUrl?: string;
  publicClient?: PublicClient;
}): Promise<bigint> {
  const client = opts.publicClient ?? createRpcClient(opts.rpcUrl ?? defaultRpcUrl());
  const [amountOut] = (await client.readContract({
    address: opts.quoter ?? defaultQuoter(),
    abi: v4QuoterAbi,
    functionName: "quoteExactInputSingle",
    args: [
      {
        poolKey: opts.key,
        zeroForOne: opts.zeroForOne,
        exactAmount: opts.amountIn,
        hookData: opts.hookData ?? "0x",
      },
    ],
  })) as unknown as readonly [bigint, bigint];
  return amountOut;
}

/** Decode the Hook Radar Shortfall revert out of a viem error, if present. */
export function findShortfall(
  error: unknown,
): { hook: Address; quoted: bigint; settled: bigint } | null {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const data = (current as { data?: unknown }).data;
    if (data && typeof data === "object") {
      const named = data as { errorName?: string; args?: readonly unknown[] };
      if (named.errorName === "Shortfall" && named.args && named.args.length >= 3) {
        return {
          hook: named.args[0] as Address,
          quoted: named.args[1] as bigint,
          settled: named.args[2] as bigint,
        };
      }
    }
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * Execute a guarded swap through Hook Radar, approving the router first if needed.
 *
 * The verdict comes from the receipt's `GuardedSwap` event (the contract's own
 * quoted/settled/clean), never from a separate off-chain quote. In Protect mode a
 * shortfall reverts with `ShortfallError`; nothing is recorded.
 */
export async function guardedSwap(
  walletClient: WalletClient,
  opts: GuardedSwapOptions,
): Promise<GuardedSwapOutcome> {
  const account = walletClient.account;
  if (!account) throw new Error("guardedSwap needs a walletClient with an account");

  const client =
    opts.publicClient ??
    createPublicClient({
      chain: walletClient.chain ?? undefined,
      transport: walletClient.transport as unknown as Transport,
    });

  const chainId = await client.getChainId();
  assertWritableChain(chainId);

  const hookWatch = opts.hookWatch ?? defaultHookWatch();
  const input = inputCurrency(opts.key, opts.zeroForOne);
  if (input.toLowerCase() === "0x0000000000000000000000000000000000000000") {
    throw new Error("Hook Radar does not support native input; wrap the token first");
  }

  const owner = account.address;

  // Approve exactly what this swap pulls. An existing allowance is reused.
  const allowance = (await client.readContract({
    address: input,
    abi: erc20Abi,
    functionName: "allowance",
    args: [owner, hookWatch],
  })) as bigint;
  if (allowance < opts.amountIn) {
    const approveHash = await walletClient.writeContract({
      address: input,
      abi: erc20Abi,
      functionName: "approve",
      args: [hookWatch, opts.amountIn],
      account,
      chain: walletClient.chain ?? null,
    } as never);
    await client.waitForTransactionReceipt({ hash: approveHash });
  }

  const args = [
    opts.key,
    opts.zeroForOne,
    opts.amountIn,
    opts.minOut ?? 0n,
    modeToUint(opts.mode),
    opts.hookData ?? "0x",
  ] as const;

  let txHash: Hex;
  try {
    txHash = await walletClient.writeContract({
      address: hookWatch,
      abi: hookWatchAbi,
      functionName: "guardedSwap",
      args,
      account: account as Account,
      chain: walletClient.chain ?? null,
    } as never);
  } catch (error) {
    const shortfall = findShortfall(error);
    if (shortfall) {
      throw new ShortfallError(shortfall.hook, shortfall.quoted, shortfall.settled);
    }
    throw error;
  }

  const receipt = await client.waitForTransactionReceipt({ hash: txHash });
  const swaps = parseEventLogs({
    abi: hookWatchAbi,
    logs: receipt.logs,
    eventName: "GuardedSwap",
  });
  if (swaps.length === 0) {
    throw new Error(`tx ${txHash} has no GuardedSwap event; cannot read the verdict`);
  }
  const recorded = parseEventLogs({
    abi: hookWatchAbi,
    logs: receipt.logs,
    eventName: "ShortfallRecorded",
  });
  return {
    quoted: swaps[0].args.quoted as bigint,
    settled: swaps[0].args.settled as bigint,
    clean: swaps[0].args.clean as boolean,
    proofId: recorded.length > 0 ? Number(recorded[0].args.proofId as bigint) : undefined,
    txHash,
  };
}
