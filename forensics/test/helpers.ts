/** Log builders for offline fixture tests (no network). */

import { encodeAbiParameters, type Address, type Hex } from "viem";
import {
  INITIALIZE_TOPIC,
  SWAP_TOPIC,
  TRANSFER_TOPIC,
  WITHDRAWAL_TOPIC,
  computePoolId,
  type PoolKey,
  type RawLog,
} from "../src/decode";

export function pad32(value: string): Hex {
  return `0x${value.replace(/^0x/, "").padStart(64, "0")}` as Hex;
}

export function makeSwapLog(opts: {
  id: Hex;
  sender: Address;
  amount0: bigint;
  amount1: bigint;
  blockNumber?: bigint;
  logIndex?: number;
  transactionHash?: Hex;
  address?: Address;
}): RawLog {
  return {
    address: opts.address ?? "0x498581ff718922c3f8e6a244956af099b2652b2b",
    topics: [SWAP_TOPIC, pad32(opts.id), pad32(opts.sender)],
    data: encodeAbiParameters(
      [
        { type: "int128" },
        { type: "int128" },
        { type: "uint160" },
        { type: "uint128" },
        { type: "int24" },
        { type: "uint24" },
      ],
      [opts.amount0, opts.amount1, 0n, 0n, 0, 3000],
    ),
    blockNumber: opts.blockNumber ?? 100n,
    logIndex: opts.logIndex ?? 0,
    transactionHash:
      opts.transactionHash ??
      "0x0000000000000000000000000000000000000000000000000000000000000001",
  };
}

export function makeTransferLog(opts: {
  token: Address;
  from: Address;
  to: Address;
  value: bigint;
  blockNumber?: bigint;
  logIndex?: number;
  transactionHash?: Hex;
}): RawLog {  return {
    address: opts.token,
    topics: [TRANSFER_TOPIC, pad32(opts.from), pad32(opts.to)],
    data: encodeAbiParameters([{ type: "uint256" }], [opts.value]),
    blockNumber: opts.blockNumber ?? 100n,
    logIndex: opts.logIndex ?? 1,
    transactionHash:
      opts.transactionHash ??
      "0x0000000000000000000000000000000000000000000000000000000000000001",
  };
}

/** WETH9 `Withdrawal(address indexed src, uint256 wad)`. */
export function makeWithdrawalLog(opts: {
  token: Address;
  src: Address;
  wad: bigint;
  blockNumber?: bigint;
  logIndex?: number;
  transactionHash?: Hex;
}): RawLog {
  return {
    address: opts.token,
    topics: [WITHDRAWAL_TOPIC, pad32(opts.src)],
    data: encodeAbiParameters([{ type: "uint256" }], [opts.wad]),
    blockNumber: opts.blockNumber ?? 100n,
    logIndex: opts.logIndex ?? 2,
    transactionHash:
      opts.transactionHash ??
      "0x0000000000000000000000000000000000000000000000000000000000000001",
  };
}

export function makeInitializeLog(opts: {
  key: PoolKey;
  blockNumber?: bigint;
  logIndex?: number;
}): RawLog {
  return {
    address: "0x498581ff718922c3f8e6a244956af099b2652b2b",
    topics: [
      INITIALIZE_TOPIC,
      pad32(computePoolId(opts.key)),
      pad32(opts.key.currency0),
      pad32(opts.key.currency1),
    ],
    data: encodeAbiParameters(
      [
        { type: "uint24" },
        { type: "int24" },
        { type: "address" },
        { type: "uint160" },
        { type: "int24" },
      ],
      [opts.key.fee, opts.key.tickSpacing, opts.key.hooks, 0n, 0],
    ),
    blockNumber: opts.blockNumber ?? 100n,
    logIndex: opts.logIndex ?? 0,
    transactionHash:
      "0x0000000000000000000000000000000000000000000000000000000000000001",
  };
}

/** ABI encode a PoolKey followed by padding, to embed in fake calldata. */
export function encodeKeyCalldata(key: PoolKey, prefix = "0xdeadbeef"): Hex {
  const encoded = encodeAbiParameters(
    [
      { type: "address" },
      { type: "address" },
      { type: "uint24" },
      { type: "int24" },
      { type: "address" },
    ],
    [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
  );
  return `${prefix}${encoded.slice(2)}` as Hex;
}
