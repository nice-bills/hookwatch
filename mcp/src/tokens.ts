/**
 * The Sepolia demo tokens, by symbol.
 *
 * `find_route`, `prepare_swap` and `safe_quote` accept `hwETH` and `hwUSD` (case-insensitive) in
 * place of their addresses, so an MCP client can route "Swap 1 hwETH for hwUSD" without being
 * told the addresses first. Both tokens have 18 decimals.
 */
import { getAddress, type Address } from "viem";
import { UserInputError } from "./errors.js";

export const DEMO_TOKENS = {
  hwETH: "0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB",
  hwUSD: "0xBFF633e3b4e1F0C9bD76F734062AeD0fa677ce8E",
} as const satisfies Record<string, Address>;

export type DemoSymbol = keyof typeof DEMO_TOKENS;
export type DemoTokens = Record<DemoSymbol, Address>;

/** Both demo tokens use 18 decimals. */
export const DEMO_DECIMALS = 18;

/** Symbol, address and decimals, in a shape an MCP tool description can list. */
export const DEMO_TOKEN_LIST = [
  { symbol: "hwETH" as const, address: DEMO_TOKENS.hwETH, decimals: DEMO_DECIMALS },
  { symbol: "hwUSD" as const, address: DEMO_TOKENS.hwUSD, decimals: DEMO_DECIMALS },
];

/** `hwETH`, `hweth` and `HWETH` all resolve; anything else is null. */
export function demoTokenSymbol(value: string): DemoSymbol | null {
  const lower = value.trim().toLowerCase();
  if (lower === "hweth") return "hwETH";
  if (lower === "hwusd") return "hwUSD";
  return null;
}

/** The symbol for a demo token address (case-insensitive), or null. */
export function demoSymbolForAddress(address: string): DemoSymbol | null {
  const lower = address.toLowerCase();
  if (lower === DEMO_TOKENS.hwETH.toLowerCase()) return "hwETH";
  if (lower === DEMO_TOKENS.hwUSD.toLowerCase()) return "hwUSD";
  return null;
}

export type ResolvedToken = {
  address: Address;
  /** The demo symbol, when the token is one of the two demo tokens. */
  symbol: DemoSymbol | null;
  /** True when the caller passed a symbol rather than an address. */
  fromSymbol: boolean;
};

/**
 * Resolve one token side: a 0x address always, a symbol only when `allowSymbols` is set
 * (the demo tokens live on Sepolia, so Base asks for addresses).
 */
export function resolveToken(value: unknown, field: string, allowSymbols: boolean): ResolvedToken {
  const raw = String(value ?? "").trim();
  const byName = demoTokenSymbol(raw);
  if (byName) {
    if (!allowSymbols) {
      throw new UserInputError(
        `${field}: ${byName} is a Sepolia demo token; give a 0x-prefixed 20-byte address for this chain.`,
      );
    }
    return { address: DEMO_TOKENS[byName], symbol: byName, fromSymbol: true };
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    throw new UserInputError(
      allowSymbols
        ? `${field} must be a 0x-prefixed 20-byte address, or one of the demo token symbols hwETH or hwUSD.`
        : `${field} must be a 0x-prefixed 20-byte address.`,
    );
  }
  const address = getAddress(raw.toLowerCase());
  return { address, symbol: demoSymbolForAddress(address), fromSymbol: false };
}

/** Resolve a token that must be one of the two demo tokens (prepare_swap). */
export function resolveDemoToken(value: unknown, field: string): { address: Address; symbol: DemoSymbol } {
  const resolved = resolveToken(value, field, true);
  if (!resolved.symbol) {
    throw new UserInputError(
      `${field} must be one of the Sepolia demo tokens: hwETH ${DEMO_TOKENS.hwETH} or hwUSD ${DEMO_TOKENS.hwUSD}.`,
    );
  }
  return { address: resolved.address, symbol: resolved.symbol };
}
