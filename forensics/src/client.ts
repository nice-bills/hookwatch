/** Public-RPC client setup and small politeness helpers. */

import { createPublicClient, http, type PublicClient } from "viem";
import type { ChainConfig } from "./chains";

export interface ClientBundle {
  client: PublicClient;
  rpcUrl: string;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function errorMessage(error: unknown): string {
  if (!error) return "unknown error";
  if (typeof error === "string") return error;
  const anyError = error as {
    shortMessage?: string;
    message?: string;
    details?: string;
  };
  return (
    anyError.shortMessage ??
    anyError.details ??
    anyError.message ??
    String(error)
  ).slice(0, 500);
}

export function rpcHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Create a client on the first public RPC that answers eth_blockNumber.
 * A single endpoint is then used for the whole run (no silent mid-run
 * switching, which would make results harder to reproduce).
 */
export async function createClient(
  chain: ChainConfig,
  rpcOverride?: string,
): Promise<ClientBundle> {
  const urls = rpcOverride
    ? [rpcOverride]
    : [chain.rpcUrl, ...chain.fallbackRpcUrls];
  const failures: string[] = [];

  for (const url of urls) {
    const client = createPublicClient({
      transport: http(url, {
        timeout: 45_000,
        retryCount: 2,
        retryDelay: 400,
      }),
    });
    try {
      await client.getBlockNumber();
      return { client, rpcUrl: url };
    } catch (e) {
      failures.push(`${rpcHost(url)}: ${errorMessage(e)}`);
      await sleep(300);
    }
  }

  throw new Error(
    `No public RPC answered. Tried:\n  ${failures.join("\n  ")}`,
  );
}

/** Retry an operation that is not covered by viem's transport retries. */
export async function withRetry<T>(
  fn: () => Promise<T>,
  attempts = 3,
  baseDelayMs = 500,
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastError = e;
      if (i < attempts - 1) await sleep(baseDelayMs * 2 ** i);
    }
  }
  throw lastError;
}
