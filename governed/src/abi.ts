/**
 * ABIs the governed scripts need beyond what `@bloxchain/sdk/abi` ships:
 * the policy, a thin quoter surface, and one router read.
 */
import type { Abi, Address, Hex } from "viem";

/** PoolKey as v4-core defines it. Order matters: it is hashed into the PoolId. */
export const poolKeyComponents = [
  { name: "currency0", type: "address" },
  { name: "currency1", type: "address" },
  { name: "fee", type: "uint24" },
  { name: "tickSpacing", type: "int24" },
  { name: "hooks", type: "address" },
] as const;

/**
 * contracts/src/governed/HookRadarPolicy.sol. Kept beside the contract on purpose: the
 * selectors are asserted in `test/abi.test.ts` against the signatures this file encodes.
 */
export const policyAbi = [
  {
    type: "function",
    name: "swapRoutine",
    stateMutability: "nonpayable",
    inputs: [
      { name: "key", type: "tuple", components: poolKeyComponents },
      { name: "zeroForOne", type: "bool" },
      { name: "amountIn", type: "uint128" },
      { name: "minOut", type: "uint256" },
    ],
    outputs: [{ name: "settled", type: "uint256" }],
  },
  {
    type: "function",
    name: "swapReviewed",
    stateMutability: "nonpayable",
    inputs: [
      { name: "key", type: "tuple", components: poolKeyComponents },
      { name: "zeroForOne", type: "bool" },
      { name: "amountIn", type: "uint128" },
      { name: "minOut", type: "uint256" },
    ],
    outputs: [{ name: "settled", type: "uint256" }],
  },
  {
    type: "function",
    name: "routineCap",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint128" }],
  },
  {
    type: "function",
    name: "router",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "event",
    name: "GovernedSwap",
    inputs: [
      { name: "account", type: "address", indexed: true },
      { name: "hook", type: "address", indexed: true },
      { name: "route", type: "uint8", indexed: false },
      { name: "amountIn", type: "uint128", indexed: false },
      { name: "settled", type: "uint256", indexed: false },
    ],
  },
  { type: "error", name: "OverRoutineCap", inputs: [{ name: "amountIn", type: "uint128" }, { name: "cap", type: "uint128" }] },
  { type: "error", name: "HookNotKnownSafe", inputs: [{ name: "hook", type: "address" }] },
  { type: "error", name: "HookFlagged", inputs: [{ name: "hook", type: "address" }] },
  { type: "error", name: "ZeroRouter", inputs: [] },
  { type: "error", name: "NativeInputUnsupported", inputs: [] },
  { type: "error", name: "TransferFailed", inputs: [] },
] as const satisfies Abi;

/** v4-periphery V4Quoter's exact-input single-pool quote (the router uses the same call). */
export const v4QuoterAbi = [
  {
    type: "function",
    name: "quoteExactInputSingle",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "poolKey", type: "tuple", components: poolKeyComponents },
          { name: "zeroForOne", type: "bool" },
          { name: "exactAmount", type: "uint128" },
          { name: "hookData", type: "bytes" },
        ],
      },
    ],
    outputs: [
      { name: "amountOut", type: "uint256" },
      { name: "gasEstimate", type: "uint256" },
    ],
  },
] as const satisfies Abi;

/** Hook Watch's own record read, used only to explain a rejection in the status output. */
export const hookWatchRecordAbi = [
  {
    type: "function",
    name: "record",
    stateMutability: "view",
    inputs: [{ name: "hook", type: "address" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "cleanTrades", type: "uint64" },
          { name: "shortfalls", type: "uint64" },
          { name: "worstGapBps", type: "uint256" },
          { name: "lastShortfallBlock", type: "uint64" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "isFlagged",
    stateMutability: "view",
    inputs: [{ name: "hook", type: "address" }],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "quoter",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
] as const satisfies Abi;

/** The policy's swap signature strings, so selector assertions have one source. */
export const POLICY_SIGNATURES = {
  swapRoutine: "swapRoutine((address,address,uint24,int24,address),bool,uint128,uint256)",
  swapReviewed: "swapReviewed((address,address,uint24,int24,address),bool,uint128,uint256)",
} as const;

/** Decoded `GovernedSwap` events, as the status output reports them. */
export type GovernedSwapSummary = {
  account: Address;
  hook: Address;
  route: number;
  amountIn: bigint;
  settled: bigint;
  txHash: Hex;
  blockNumber: bigint;
};
