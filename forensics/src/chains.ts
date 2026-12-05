/**
 * Uniswap v4 deployment addresses for the chains this lane supports.
 *
 * Source: https://developers.uniswap.org/llms.mdx/docs/protocols/v4/deployments
 * (checked 5 Dec 2026; the Base and Sepolia rows on that page match the
 * addresses below).
 *
 * Only public RPC endpoints are used here. `https://mainnet.base.org` is the
 * official Base public RPC, but it currently answers `eth_getLogs` with
 * "request limit reached", so the default Base endpoint is the equally public
 * publicnode endpoint and `mainnet.base.org` is kept as a last-resort
 * fallback. Any endpoint can be overridden with `--rpc`.
 */

export type ChainName = "base" | "sepolia";

export interface ChainConfig {
  name: ChainName;
  chainId: number;
  /** Default public RPC (no key, no paid plan). */
  rpcUrl: string;
  /** Additional free public RPCs, tried only if the default fails at startup. */
  fallbackRpcUrls: string[];
  poolManager: `0x${string}`;
  v4Quoter: `0x${string}`;
  positionManager: `0x${string}`;
  stateView: `0x${string}`;
  /** Wrapped native currency (used only for display/notes). */
  wrappedNative: `0x${string}`;
  /** First block the v4 PoolManager existed on this chain (best effort). */
  v4DeployBlock?: number;
  explorerTx: string;
}

export const DEPLOYMENTS_SOURCE =
  "https://developers.uniswap.org/llms.mdx/docs/protocols/v4/deployments";

export const CHAINS: Record<ChainName, ChainConfig> = {
  base: {
    name: "base",
    chainId: 8453,
    rpcUrl: "https://base-rpc.publicnode.com",
    fallbackRpcUrls: ["https://1rpc.io/base", "https://mainnet.base.org"],
    poolManager: "0x498581ff718922c3f8e6a244956af099b2652b2b",
    v4Quoter: "0xE1A6C5803e3c44368b171BD680c7D32dfc92CA47",
    positionManager: "0x7c5f5a4bbd8fd63184577525326123b519429bdc",
    stateView: "0xa3c0c9b65bad0b08107aa264b0f3db444b867a71",
    wrappedNative: "0x4200000000000000000000000000000000000006",
    // PoolManager bytecode first appears around Base block 25,351,000
    // (checked 5 Dec 2026 via eth_getCode on an archive RPC; publicnode
    // returns 0x for blocks its archive does not serve, so it under-reports
    // the deployment height). 25,350,000 is a safe floor.
    v4DeployBlock: 25_350_000,
    explorerTx: "https://basescan.org/tx/",
  },
  sepolia: {
    name: "sepolia",
    chainId: 11155111,
    rpcUrl: "https://ethereum-sepolia-rpc.publicnode.com",
    fallbackRpcUrls: ["https://rpc.sepolia.org"],
    poolManager: "0xE03A1074c86CFeDd5C142C4F04F1a1536e203543",
    v4Quoter: "0x68aFa8b853cAa7a2D40B0F6AEE5C4DbC147C8244",
    positionManager: "0x429ba70129df741B2Ca2a85BC3A2a3328e5c09b4",
    stateView: "0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c",
    wrappedNative: "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14",
    explorerTx: "https://sepolia.etherscan.io/tx/",
  },
};

export const NATIVE_CURRENCY =
  "0x0000000000000000000000000000000000000000" as const;

export function isChainName(value: string): value is ChainName {
  return value === "base" || value === "sepolia";
}
