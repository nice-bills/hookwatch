import { encodeAbiParameters, keccak256, type Abi, type Hex } from "viem";
import type { PoolKey } from "./types";

/** v4 PoolKey as an ABI tuple. */
export const poolKeyComponents = [
  { name: "currency0", type: "address" },
  { name: "currency1", type: "address" },
  { name: "fee", type: "uint24" },
  { name: "tickSpacing", type: "int24" },
  { name: "hooks", type: "address" },
] as const;

const hookRecordComponents = [
  { name: "cleanTrades", type: "uint64" },
  { name: "shortfalls", type: "uint64" },
  { name: "worstGapBps", type: "uint256" },
  { name: "lastShortfallBlock", type: "uint64" },
] as const;

const shortfallProofComponents = [
  { name: "hook", type: "address" },
  { name: "poolId", type: "bytes32" },
  { name: "trader", type: "address" },
  { name: "zeroForOne", type: "bool" },
  { name: "amountIn", type: "uint128" },
  { name: "quoted", type: "uint256" },
  { name: "settled", type: "uint256" },
  { name: "blockNumber", type: "uint64" },
] as const;

/** ABI of contracts/src/interfaces/IHookWatch.sol (frozen). */
export const hookWatchAbi = [
  {
    type: "function",
    name: "guardedSwap",
    stateMutability: "nonpayable",
    inputs: [
      { name: "key", type: "tuple", components: poolKeyComponents },
      { name: "zeroForOne", type: "bool" },
      { name: "amountIn", type: "uint128" },
      { name: "minOut", type: "uint256" },
      { name: "mode", type: "uint8" },
      { name: "hookData", type: "bytes" },
    ],
    outputs: [{ name: "settled", type: "uint256" }],
  },
  {
    type: "function",
    name: "record",
    stateMutability: "view",
    inputs: [{ name: "hook", type: "address" }],
    outputs: [{ name: "", type: "tuple", components: hookRecordComponents }],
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
    name: "proof",
    stateMutability: "view",
    inputs: [{ name: "proofId", type: "uint256" }],
    outputs: [{ name: "", type: "tuple", components: shortfallProofComponents }],
  },
  {
    type: "function",
    name: "proofCount",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "hooksSeen",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address[]" }],
  },
  {
    type: "event",
    name: "GuardedSwap",
    inputs: [
      { name: "hook", type: "address", indexed: true },
      { name: "poolId", type: "bytes32", indexed: true },
      { name: "trader", type: "address", indexed: true },
      { name: "quoted", type: "uint256", indexed: false },
      { name: "settled", type: "uint256", indexed: false },
      { name: "clean", type: "bool", indexed: false },
    ],
  },
  {
    type: "event",
    name: "ShortfallRecorded",
    inputs: [
      { name: "proofId", type: "uint256", indexed: true },
      { name: "hook", type: "address", indexed: true },
      { name: "poolId", type: "bytes32", indexed: true },
      { name: "gapBps", type: "uint256", indexed: false },
    ],
  },
  { type: "error", name: "Shortfall", inputs: [
    { name: "hook", type: "address" },
    { name: "quoted", type: "uint256" },
    { name: "settled", type: "uint256" },
  ] },
  { type: "error", name: "QuoteFailed", inputs: [] },
  { type: "error", name: "ExactInputOnly", inputs: [] },
  { type: "error", name: "MinOutNotMet", inputs: [
    { name: "settled", type: "uint256" },
    { name: "minOut", type: "uint256" },
  ] },
] as const satisfies Abi;

/** IHookWatch.Mode. */
export const Mode = { Report: 0, Protect: 1 } as const;

/** Minimal ERC20 surface used for approvals and balance display. */
export const erc20Abi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "owner", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ name: "", type: "bool" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint8" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "string" }] },
] as const satisfies Abi;

/** contracts/script/TestToken.sol. `mint` is deployer-only, by design. */
export const testTokenAbi = [
  {
    type: "function",
    name: "mint",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "deployer",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
] as const satisfies Abi;

/** v4-periphery V4Quoter, quoteExactInputSingle. */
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

/** PoolId = keccak256(abi.encode(PoolKey)), identical to v4-core. */
export function computePoolId(key: PoolKey): Hex {
  return keccak256(encodeAbiParameters([{ type: "tuple", components: poolKeyComponents }], [key]));
}
