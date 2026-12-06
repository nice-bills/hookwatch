import {
  encodeFunctionData,
  getAddress,
  isAddress,
  parseUnits,
  type Address,
  type PublicClient,
} from "viem";
import {
  SEPOLIA_CHAIN_ID,
  createRpcClient,
  defaultHookWatch,
  erc20Abi,
  hookWatchAbi,
  quoteGuardedSwap,
  type PoolKey,
} from "@hookwatch/sdk";
import { findRouteTool, type FindRouteDeps } from "./find-route.js";
import { UserInputError } from "./tools.js";

/**
 * `prepare_swap`: turn "swap 1 hwETH for hwUSD" into unsigned Sepolia transactions.
 *
 * Read-only in every sense: this tool picks the pool with `find_route`, reads the visitor's
 * balance and allowance when a wallet is supplied, quotes the pool with Uniswap's V4Quoter and
 * returns calldata. It never signs, never sends, needs no key, and never touches mainnet. The
 * visitor approves each step in their own wallet.
 */

/** The Sepolia router that performs the guarded swap (Protect mode reverts on a shortfall). */
export const SWAP_ROUTER: Address = defaultHookWatch();
/** Sepolia demo faucet (5 hwETH + 5 hwUSD once per day). */
export const DEMO_FAUCET: Address = "0x5d39a8b1b4cDd53966bEc0414A5614025F5e6f35";
/** Protect: the router itself reverts the swap if the hook pays less than the quote. */
export const PROTECT_MODE = 1;
/** minOut is the quote minus this many basis points (1%). */
export const SLIPPAGE_BPS = 100n;
export const MAX_WHOLE_TOKENS = 5n;

export type DemoTokens = {
  hwETH: Address;
  hwUSD: Address;
};

export const DEMO_TOKENS: DemoTokens = {
  hwETH: "0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB",
  hwUSD: "0xBFF633e3b4e1F0C9bD76F734062AeD0fa677ce8E",
};

/** Both demo tokens use 18 decimals. */
export const DEMO_DECIMALS = 18;

/** Minimal faucet ABI: the only call prepare_swap builds is `claim()`. */
export const faucetAbi = [
  {
    type: "function",
    name: "claim",
    stateMutability: "nonpayable",
    inputs: [],
    outputs: [],
  },
] as const;

export type SwapStep = {
  /** Plain words for the wallet prompt. */
  label: string;
  to: Address;
  data: `0x${string}`;
  value: "0";
};

export type PrepareSwapInput = {
  tokenIn: string;
  tokenOut: string;
  /** Whole demo tokens, e.g. "1" or "0.5". At most 5. */
  amount: string | number;
  /** Optional visitor address: enables the balance/allowance reads and the faucet step. */
  wallet?: string;
};

export type PrepareSwapDeps = {
  /** Tests only: replaces `find_route` (pool choice, verdicts, quote). */
  findRoute?: typeof findRouteTool;
  findRouteDeps?: FindRouteDeps;
  /** Tests only: replaces the Sepolia RPC client used for allowance/balance. */
  publicClient?: Pick<PublicClient, "readContract">;
  /** Tests only: replaces the V4Quoter read that produces `quotedOut`. */
  quote?: (args: { key: PoolKey; zeroForOne: boolean; amountIn: bigint }) => Promise<bigint>;
  /** Tests only: overrides the router (defaults to the Sepolia deployment). */
  router?: Address;
  /** Tests only: overrides the faucet. */
  faucet?: Address;
};

export type PrepareSwapResult = {
  text: string;
  json: Record<string, unknown>;
};

type TokenInfo = { address: Address; symbol: string };

function demoSymbol(address: string): string | null {
  const lower = address.toLowerCase();
  if (lower === DEMO_TOKENS.hwETH.toLowerCase()) return "hwETH";
  if (lower === DEMO_TOKENS.hwUSD.toLowerCase()) return "hwUSD";
  return null;
}

/** Resolve one side of the pair, refusing anything that is not a Sepolia demo token. */
function demoToken(value: unknown, field: string): TokenInfo {
  const raw = String(value ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    throw new UserInputError(`${field} must be a 0x-prefixed 20-byte address.`);
  }
  const address = getAddress(raw.toLowerCase());
  const symbol = demoSymbol(address);
  if (!symbol) {
    throw new UserInputError(
      `prepare_swap only handles the Sepolia demo tokens: hwETH ${DEMO_TOKENS.hwETH} and hwUSD ${DEMO_TOKENS.hwUSD}.`,
    );
  }
  return { address, symbol };
}

/**
 * `amount` is in whole demo tokens (both have 18 decimals), max 5. Returns raw units.
 * Decimals up to 18 are accepted so "0.5" works, but nothing above 5 tokens is prepared.
 */
export function parseWholeTokens(value: string | number): bigint {
  const raw = typeof value === "number" ? String(value) : String(value ?? "").trim();
  if (!/^\d+(\.\d{1,18})?$/.test(raw)) {
    throw new UserInputError(
      'amount must be a token amount like "1" (whole tokens, up to 18 decimals).',
    );
  }
  const amount = parseUnits(raw, DEMO_DECIMALS);
  if (amount <= 0n) throw new UserInputError("amount must be greater than 0.");
  if (amount > MAX_WHOLE_TOKENS * 10n ** BigInt(DEMO_DECIMALS)) {
    throw new UserInputError(`amount must be ${MAX_WHOLE_TOKENS} tokens or less.`);
  }
  return amount;
}

/** The visitor address the steps are prepared for. Unknown wallets are a hard error. */
export function parseWallet(value: unknown): Address {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) {
    throw new UserInputError("wallet must be a 0x-prefixed 20-byte address.");
  }
  return getAddress(value.toLowerCase());
}

function allowanceFor(client: Pick<PublicClient, "readContract">, token: Address, owner: Address, spender: Address): Promise<bigint> {
  return client
    .readContract({
      address: token,
      abi: erc20Abi,
      functionName: "allowance",
      args: [owner, spender],
    })
    .then((value) => value as bigint);
}

function balanceOf(client: Pick<PublicClient, "readContract">, token: Address, owner: Address): Promise<bigint> {
  return client
    .readContract({
      address: token,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [owner],
    })
    .then((value) => value as bigint);
}

/** One decimal string for the wallet card, no rounding surprises for demo amounts. */
function wholeTokenLabel(amount: bigint): string {
  const whole = amount / 10n ** BigInt(DEMO_DECIMALS);
  const fraction = (amount % 10n ** BigInt(DEMO_DECIMALS)).toString().padStart(DEMO_DECIMALS, "0").replace(/0+$/, "");
  return fraction === "" ? whole.toString() : `${whole}.${fraction}`;
}

/**
 * Build the unsigned steps for a Sepolia demo swap. Never signs, never sends.
 *
 * The pool comes from `find_route`; a flagged or unrankable best is refused. `quotedOut` is
 * Uniswap's V4Quoter read for that exact pool, and `minOut` is it minus 1%. Steps, in order:
 * the faucet claim (only when the wallet's balance is short), the approval (only when the
 * wallet's allowance is below `amountIn`), then the guarded swap in Protect mode.
 */
export async function prepareSwapTool(
  input: PrepareSwapInput,
  deps: PrepareSwapDeps = {},
): Promise<PrepareSwapResult> {
  const tokenIn = demoToken(input.tokenIn, "tokenIn");
  const tokenOut = demoToken(input.tokenOut, "tokenOut");
  if (tokenIn.address.toLowerCase() === tokenOut.address.toLowerCase()) {
    throw new UserInputError("tokenIn and tokenOut must be different demo tokens.");
  }
  const amountIn = parseWholeTokens(input.amount);
  const wallet = input.wallet === undefined || input.wallet === null ? null : parseWallet(input.wallet);
  const router = deps.router ?? SWAP_ROUTER;
  const faucet = deps.faucet ?? DEMO_FAUCET;

  // Pool choice and safety verdicts are find_route's job; prepare_swap never picks a pool.
  const route = await (deps.findRoute ?? findRouteTool)(
    { tokenIn: tokenIn.address, tokenOut: tokenOut.address, amount: amountIn.toString(), chain: "sepolia" },
    deps.findRouteDeps,
  );
  const best = route.json.best as
    | {
        label?: unknown;
        hooks?: unknown;
        verdict?: unknown;
        tier?: unknown;
        pool?: { currency0?: unknown; currency1?: unknown; fee?: unknown; tickSpacing?: unknown; hooks?: unknown };
      }
    | null
    | undefined;
  const advice = typeof route.json.advice === "string" ? route.json.advice : "";
  if (!best || typeof best !== "object") {
    throw new UserInputError(
      `No clean pool to swap through, so Hook Radar will not prepare this swap.${advice ? ` ${advice}` : ""}`,
    );
  }
  if (best.verdict === "flagged") {
    throw new UserInputError(
      `The best pool for this pair is flagged, so Hook Radar will not prepare this swap.${advice ? ` ${advice}` : ""}`,
    );
  }
  const pool = best.pool;
  if (!pool || typeof pool !== "object") {
    throw new UserInputError("find_route did not return a pool key, so the swap cannot be prepared.");
  }
  const currency0 = (pool.currency0 as Address | undefined) ?? tokenIn.address;
  const currency1 = (pool.currency1 as Address | undefined) ?? tokenOut.address;
  const key: PoolKey = {
    currency0,
    currency1,
    fee: Number(pool.fee),
    tickSpacing: Number(pool.tickSpacing),
    hooks: (pool.hooks as Address | undefined) ?? ("0x0000000000000000000000000000000000000000" as Address),
  };
  if (
    !Number.isInteger(key.fee) ||
    key.fee < 0 ||
    !Number.isInteger(key.tickSpacing) ||
    key.tickSpacing === 0 ||
    typeof key.hooks !== "string"
  ) {
    throw new UserInputError("find_route returned an unusable pool key, so the swap cannot be prepared.");
  }
  const zeroForOne =
    tokenIn.address.toLowerCase() === currency0.toLowerCase()
      ? true
      : tokenIn.address.toLowerCase() === currency1.toLowerCase()
        ? false
        : null;
  if (zeroForOne === null) {
    throw new UserInputError("The pool find_route picked does not hold this token pair.");
  }

  const client = deps.publicClient ?? createRpcClient();
  const quote = deps.quote ?? ((args: { key: PoolKey; zeroForOne: boolean; amountIn: bigint }) =>
    quoteGuardedSwap({ ...args, publicClient: client as PublicClient }));
  const quotedOut = await quote({ key, zeroForOne, amountIn });
  if (quotedOut <= 0n) {
    throw new UserInputError("That pool quotes no output for this amount, so there is nothing to prepare.");
  }
  const minOut = (quotedOut * (10_000n - SLIPPAGE_BPS)) / 10_000n;

  const steps: SwapStep[] = [];
  let balance: bigint | null = null;
  let allowance: bigint | null = null;
  if (wallet) {
    balance = await balanceOf(client, tokenIn.address, wallet);
    allowance = await allowanceFor(client, tokenIn.address, wallet, router);
    if (balance < amountIn) {
      steps.push({
        label: `Claim 5 hwETH and 5 hwUSD from the Sepolia demo faucet (once per day)`,
        to: faucet,
        data: encodeFunctionData({ abi: faucetAbi, functionName: "claim" }),
        value: "0",
      });
    }
  }
  // Without a wallet the allowance is unknown, so the approval is always offered: the visitor's
  // wallet skips a redundant approval cheaply, while a missing one would revert the swap.
  if (!wallet || (allowance !== null && allowance < amountIn)) {
    steps.push({
      label: `Approve ${tokenIn.symbol} for the Hook Radar router`,
      to: tokenIn.address,
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: "approve",
        args: [router, amountIn],
      }),
      value: "0",
    });
  }
  steps.push({
    label: `Guarded swap ${wholeTokenLabel(amountIn)} ${tokenIn.symbol} for ${tokenOut.symbol} (Protect mode, min out ${wholeTokenLabel(minOut)} ${tokenOut.symbol})`,
    to: router,
    data: encodeFunctionData({
      abi: hookWatchAbi,
      functionName: "guardedSwap",
      args: [key, zeroForOne, amountIn, minOut, PROTECT_MODE, "0x"],
    }),
    value: "0",
  });

  const labels = steps.map((step, index) => `${index + 1}. ${step.label}`).join("\n");
  const short = wallet && balance !== null && balance < amountIn;
  const text = [
    `Prepared a Sepolia swap: ${wholeTokenLabel(amountIn)} ${tokenIn.symbol} for at least ` +
      `${wholeTokenLabel(minOut)} ${tokenOut.symbol} (quoted ${wholeTokenLabel(quotedOut)}), Protect mode ` +
      `through the ${String(best.label ?? "best")} pool.`,
    short
      ? `Your ${tokenIn.symbol} balance is below the amount, so the faucet claim is included.`
      : "Nothing has been signed or sent: approve each step in your wallet.",
    labels,
  ].join("\n");

  return {
    text,
    json: {
      chainId: SEPOLIA_CHAIN_ID,
      chain: "sepolia",
      router,
      poolKey: key,
      pool: {
        label: best.label ?? null,
        hooks: key.hooks,
        verdict: best.verdict ?? null,
        tier: best.tier ?? null,
      },
      zeroForOne,
      amountIn: amountIn.toString(),
      quotedOut: quotedOut.toString(),
      minOut: minOut.toString(),
      mode: PROTECT_MODE,
      wallet,
      steps,
    },
  };
}
