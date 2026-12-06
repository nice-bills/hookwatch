// ENSv2 deployment + Hook Radar namespace configuration.
//
// Contract addresses are from the official Sepolia (ENSv2) table:
// https://docs.ens.domains/learn/deployments#sepolia-ensv2
// (checked 2026-12-05; artifacts under
//  https://github.com/ensdomains/contracts-v2/tree/5026725/contracts/deployments/sepolia)

export const ENS_SEPOLIA = {
  chainId: 11155111,
  // Universal Resolver entry point (UpgradableUniversalResolverProxy).
  // Every read below goes through this proxy so PermissionedResolver wildcard
  // resolution works exactly as it does for the ENS app.
  universalResolver: '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe',
  // UniversalResolverV2 implementation behind the proxy.
  universalResolverImpl: '0x24E1D8e068620B647CA097f961A61055f4f42D72',
  universalHelper: '0xd453e5Bdb62CC3beA84341B1e306319C8Ffd7DFe',
  ethRegistrar: '0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3',
  // Permissioned Registry that holds .eth names.
  ethRegistry: '0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4',
  verifiableFactory: '0xDa70306C98E97eCe36F997a21368e53298572991',
  permissionedResolverImpl: '0x115eb53F0c60696633855F90b138178Fb40b2b2C',
  userRegistryImpl: '0x0822d199699f0a9D378617817a1439663234a126',
  labelStore: '0xed8246FF02203a4d4cb262bD78bEAA7408A57cAE',
  mockUSDC: '0x240b0316Df57887DBBE58b586508b19e633a14aa',
  mockDAI: '0xF6faC8A58a0BE13b9197f27C41B73162Fe32572b',
  standardRentPriceOracle: '0x8196665D4ca7488B6474a9EC8E7d2719FB42263A',
} as const

const strip = (name: string) => name.toLowerCase().replace(/^0x/, '')

/** Root name Hook Radar registers. On a fresh Sepolia fork `hookwatch.eth` is free. */
export const ROOT_NAME = (process.env.HOOKWATCH_ROOT ?? 'hookwatch.eth').toLowerCase()

/** The subtree that holds one label per hook (resolver records + reserved tokens). */
export const HOOKS_NAMESPACE = (process.env.HOOKWATCH_NAMESPACE ?? `hooks.${ROOT_NAME}`).toLowerCase()

/** Label used by the spike (a fresh .eth registration). */
export const SPIKE_LABEL = process.env.HOOKWATCH_LABEL ?? 'hookwatch'

// Local anvil fork (started by run-spike.sh / the test helper).
export const LOCAL_RPC = process.env.ANVIL_RPC ?? 'http://127.0.0.1:8548'
export const SEPOLIA_RPC = process.env.SEPOLIA_RPC ?? 'https://ethereum-sepolia-rpc.publicnode.com'
/** Default RPC for CLI tools: local fork first so `keeper`/`lookup` work after setup. */
export const RPC_URL = process.env.RPC_URL ?? LOCAL_RPC

// Anvil's well-known test keys. Never use these off anvil.
export const ANVIL_SECRETS = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
] as const

export const OWNER_PRIVATE_KEY = (process.env.OWNER_PRIVATE_KEY ??
  ANVIL_SECRETS[0]) as `0x${string}`
/** Keeper key: granted ROLE_SET_TEXT on the resolver (+ ROLE_REGISTRAR on the hooks registry). */
export const KEEPER_PRIVATE_KEY = (process.env.KEEPER_PRIVATE_KEY ??
  ANVIL_SECRETS[1]) as `0x${string}`

// ENS EAC role bitmaps (docs.ens.domains/ensv2/enhanced-access-control).
export const RESOLVER_ROLE = {
  SET_ADDRESS: 1n << 0n,
  SET_TEXT: 1n << 4n,
  SET_CONTENTHASH: 1n << 8n,
  SET_ABI: 1n << 12n,
  SET_INTERFACE: 1n << 16n,
  SET_NAME: 1n << 20n,
  SET_DATA: 1n << 24n,
  LINK: 1n << 28n,
  CAN_NAME: 1n << 120n,
  UPGRADE: 1n << 124n,
} as const

/** Alias used by the record helpers/tests. */
export const ROLE = RESOLVER_ROLE

export const REGISTRY_ROLE = {
  REGISTRAR: 1n << 0n,
  REGISTER_RESERVED: 1n << 4n,
  SET_PARENT: 1n << 8n,
  UNREGISTER: 1n << 12n,
  RENEW: 1n << 16n,
  SET_SUBREGISTRY: 1n << 20n,
  SET_RESOLVER: 1n << 24n,
  SET_URI: 1n << 36n,
  UPGRADE: 1n << 124n,
} as const

/** Every regular role plus every admin role (docs use this for fresh proxies). */
export const ALL_ROLES = 0x1111111111111111111111111111111111111111111111111111111111111111n

/** Hook Radar text-record keys mirrored into ENS. */
export const RECORD_KEYS = {
  status: 'hookwatch.status',
  clean: 'hookwatch.clean',
  shortfalls: 'hookwatch.shortfalls',
  worstGapBps: 'hookwatch.worst-gap-bps',
  lastProof: 'hookwatch.last-proof',
  // ENSIP-26 agent discovery.
  agentContext: 'agent-context',
  agentEndpoint: 'agent-endpoint',
  agentEndpointWeb: 'agent-endpoint[web]',
  // Agent seat helper: the ERC-8004 id this seat links to, so a re-run can find
  // it without a local state file.
  agentId: 'agent-id',
  // Root-name records.
  router: 'hookwatch.router',
  chain: 'hookwatch.chain',
  // Discovery layer: the v4 pools Hook Radar watches (compact JSON array).
  pools: 'hookwatch.pools',
  url: 'url',
  description: 'description',
} as const

/**
 * ERC-8004 Identity Registry on Sepolia (canonical deployment, verified source:
 * register() / register(string) / register(string, MetadataEntry[])).
 */
export const ERC8004 = {
  chainId: 11155111,
  identityRegistry: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
} as const

/** Root + agent default URLs. Override with HOOKWATCH_URL on a live deploy. */
export const HOOKWATCH_URL = process.env.HOOKWATCH_URL ?? 'https://hookwatch-2fnt.onrender.com'
/** Hook Radar's public MCP server (read-only); published as the root's ENSIP-26 agent-endpoint. */
export const HOOKRADAR_MCP_URL = process.env.HOOKRADAR_MCP_URL ?? 'https://hookradar-mcp.onrender.com/mcp'

export const ETHERSCAN_TX = (hash: string) => `https://sepolia.etherscan.io/tx/${hash}`

/** Where live mode records what it deployed (keeper/lookup can read it). */
export const LIVE_DEPLOYMENTS_FILE = process.env.ENS_LIVE_DEPLOYMENTS ?? 'deployments.live.json'

export const YEAR = 31_536_000n

/** Where setup writes the local deployment so keeper/lookup/tests can find it. */
export const DEPLOYMENTS_FILE = process.env.ENS_DEPLOYMENTS ?? 'deployments.local.json'

export const hookLabel = (hook: string): string => {
  const clean = strip(hook)
  if (!/^[0-9a-f]{40}$/.test(clean)) throw new Error(`invalid hook address: ${hook}`)
  return clean
}
