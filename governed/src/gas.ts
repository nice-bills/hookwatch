/**
 * Gas sizing. Sepolia is charging roughly ten times the usual gas per operation right now
 * (a plain ETH transfer lands around 207k), so nothing is hard-coded: every write is estimated
 * and sent at twice the estimate, capped at 30M.
 */
import type { EstimateContractGasParameters, PublicClient } from "viem";
import { GAS_CEILING, GAS_MULTIPLIER } from "./config.js";

/** Twice the estimate, capped. Inputs above the cap come back as the cap. */
export function padGas(estimate: bigint, ceiling: bigint = GAS_CEILING): bigint {
  if (estimate <= 0n) throw new Error(`cannot size a transaction from a zero gas estimate`);
  const padded = estimate * GAS_MULTIPLIER;
  return padded > ceiling ? ceiling : padded;
}

/**
 * The mint needs both numbers: the catalog's `sendWithGasLimit` is the floor the network's
 * gas regime dictates (100M on Sepolia today), and the estimate×2 is the observed cost. Take
 * the larger, then clamp to the network's declared `maxTxGas` when it is known — asking above
 * it is a rejected transaction, not a safer one.
 */
export function mintGas(catalog: bigint, estimate: bigint | undefined, maxTxGas?: bigint): bigint {
  if (estimate === undefined || estimate <= 0n) return catalog;
  const twice = estimate * GAS_MULTIPLIER;
  const required = twice > catalog ? twice : catalog;
  if (maxTxGas !== undefined && required > maxTxGas) return maxTxGas;
  return required;
}

/** One `eth_estimateGas` for a contract call, then {@link padGas}. */
export async function estimateAndPad(
  client: PublicClient,
  params: EstimateContractGasParameters,
  ceiling: bigint = GAS_CEILING,
): Promise<bigint> {
  const estimate = await client.estimateContractGas(params);
  return padGas(estimate, ceiling);
}
