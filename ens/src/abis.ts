import { parseAbi, parseAbiItem } from 'viem'

// Minimal ABIs for the ENSv2 Sepolia deployment (docs.ens.domains/ensv2).
// Function/event signatures below were checked against the official deployment
// artifacts in ensdomains/contracts-v2 (contracts/deployments/sepolia/*.json).

export const erc20Abi = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
  'function mint(address to, uint256 amount)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
])

export const ethRegistrarAbi = parseAbi([
  'function isAvailable(string label) view returns (bool)',
  'function makeCommitment(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, bytes32 referrer) pure returns (bytes32)',
  'function commit(bytes32 commitment)',
  'function commitmentAt(bytes32 commitment) view returns (uint64)',
  'function register(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, address paymentToken, bytes32 referrer) returns (uint256 tokenId)',
  'function getRegisterPrice(string label, uint64 duration, address paymentToken) view returns (uint256 base, uint256 premium)',
  'function MIN_COMMITMENT_AGE() view returns (uint64)',
  'function MAX_COMMITMENT_AGE() view returns (uint64)',
  'function MIN_REGISTER_DURATION() view returns (uint64)',
  'function ETH_REGISTRY() view returns (address)',
  'event NameRegistered(uint256 indexed tokenId, string label, address owner, address subregistry, address resolver, uint64 duration, address paymentToken, bytes32 indexed referrer, uint256 base, uint256 premium)',
])

export const verifiableFactoryAbi = parseAbi([
  'function deployProxy(address implementation, uint256 salt, bytes data) returns (address)',
  'function predictProxyAddress(address implementation, uint256 salt) view returns (address)',
  'function proxyLogic() view returns (address)',
  'function verifyContract(address proxy) view returns (address)',
  'event ProxyDeployed(address indexed sender, address indexed proxyAddress, uint256 salt, address implementation)',
])

export const permissionedResolverAbi = parseAbi([
  'function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)',
  'function setText(bytes name, string key, string value)',
  'function setAddress(bytes name, uint256 coinType, bytes addressBytes)',
  'function setContenthash(bytes name, bytes hash)',
  'function multicall(bytes[] calls) returns (bytes[] results)',
  'function resolve(bytes name, bytes data) view returns (bytes)',
  'function getRecordId(bytes32 node) view returns (uint256)',
  'function getRecordCount() view returns (uint256)',
  'function grantRootRoles(uint256 roleBitmap, address account) returns (bool)',
  'function grantSetterRoles(bytes setter, address account) returns (bool)',
  'function hasRootRoles(uint256 roleBitmap, address account) view returns (bool)',
  'function hasRoles(uint256 resource, uint256 roleBitmap, address account) view returns (bool)',
  'function revokeRootRoles(uint256 roleBitmap, address account) returns (bool)',
  'function ROOT_RESOURCE() view returns (uint256)',
  'event TextUpdated(uint256 indexed recordId, bytes32 indexed keyHash, string key, string value)',
])

export const permissionedRegistryAbi = parseAbi([
  'function initialize((address account, uint256 roleBitmap)[] grants)',
  'function findTokenId(string label) view returns (uint256)',
  'function findOwner(string label) view returns (address)',
  'function findExpiry(string label) view returns (uint64)',
  'function getResolver(string label) view returns (address)',
  'function getSubregistry(string label) view returns (address)',
  'function getState(uint256 anyId) view returns ((uint8 status, uint64 expiry, address latestOwner, uint256 tokenId, uint256 resource))',
  'function getStatus(uint256 anyId) view returns (uint8)',
  'function getTokenId(uint256 anyId) view returns (uint256)',
  'function setResolver(uint256 anyId, address resolver)',
  'function setSubregistry(uint256 anyId, address registry)',
  'function register(string label, address owner, address subregistry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256 tokenId)',
  'function grantRootRoles(uint256 roleBitmap, address account) returns (bool)',
  'function hasRootRoles(uint256 roleBitmap, address account) view returns (bool)',
  'function ROOT_RESOURCE() view returns (uint256)',
  'event LabelRegistered(uint256 indexed tokenId, bytes32 indexed labelHash, string label, address owner, uint64 expiry, address sender)',
  'event LabelReserved(uint256 indexed tokenId, bytes32 indexed labelHash, string label, uint64 expiry, address sender)',
  'event SubregistryUpdated(uint256 indexed tokenId, address subregistry, address sender)',
])

export const universalResolverAbi = parseAbi([
  'function resolve(bytes name, bytes data) view returns (bytes result, address resolver)',
  'function findResolver(bytes name) view returns (address resolver, bytes32 node, uint256 offset)',
  'function requireResolver(bytes name) view returns (address resolver)',
])

/** HookStatusResolver read surface (contracts/src/ens/HookStatusResolver.sol). */
export const hookStatusResolverAbi = parseAbi([
  'function hookWatch() view returns (address)',
  'function MAX_PROOF_SCAN() view returns (uint256)',
])

/** ENSIP-10 record read through the Universal Resolver (`resolve(name, addr(node))`). */
export const resolverAddrAbi = parseAbi(['function addr(bytes32 node) view returns (address)'])

// ERC-8004 Identity Registry (Sepolia). Split ABIs because `register` is
// overloaded; viem cannot pick an overload from the function name alone.
export const erc8004RegisterUriAbi = parseAbi(['function register(string agentURI) returns (uint256 agentId)'])
export const erc8004RegisterNoArgAbi = parseAbi(['function register() returns (uint256 agentId)'])
export const erc8004ReadAbi = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function balanceOf(address owner) view returns (uint256)',
  'function ownerOf(uint256 agentId) view returns (address)',
  'function tokenURI(uint256 agentId) view returns (string)',
  'function getMetadata(uint256 agentId, string metadataKey) view returns (bytes)',
  'function getAgentWallet(uint256 agentId) view returns (address)',
])
export const registeredEvent = parseAbiItem(
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
)

// Read surface of contracts/src/interfaces/IHookWatch.sol (frozen interface).
export const hookWatchAbi = parseAbi([
  'function guardedSwap((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, bool zeroForOne, uint128 amountIn, uint256 minOut, uint8 mode, bytes hookData) returns (uint256 settled)',
  'function record(address hook) view returns ((uint64 cleanTrades, uint64 shortfalls, uint256 worstGapBps, uint64 lastShortfallBlock))',
  'function isFlagged(address hook) view returns (bool)',
  'function proof(uint256 proofId) view returns ((address hook, bytes32 poolId, address trader, bool zeroForOne, uint128 amountIn, uint256 quoted, uint256 settled, uint64 blockNumber))',
  'function proofCount() view returns (uint256)',
  'function hooksSeen() view returns (address[] hooks)',
  'event ShortfallRecorded(uint256 indexed proofId, address indexed hook, bytes32 indexed poolId, uint256 gapBps)',
])

/**
 * The one event the keeper indexes. `proofId` and `hook` are indexed, so the
 * latest proof for a hook is a single `getLogs` filtered by the hook topic.
 * PoolId is user-defined value type bytes32, identical on the wire.
 */
export const shortfallRecordedEvent = parseAbiItem(
  'event ShortfallRecorded(uint256 indexed proofId, address indexed hook, bytes32 indexed poolId, uint256 gapBps)',
)

// Test-only MockHookWatch (ens/contracts/src/MockHookWatch.sol) adds seed().
export const mockHookWatchAbi = parseAbi([
  'function seed(address hook, uint64 cleanTrades, uint64 shortfalls, uint256 worstGapBps, uint64 lastShortfallBlock)',
  'function seedProof(address hook, bytes32 poolId, address trader, bool zeroForOne, uint128 amountIn, uint256 quoted, uint256 settled, uint64 blockNumber) returns (uint256 proofId)',
  'function hooksSeen() view returns (address[] hooks)',
  'function record(address hook) view returns ((uint64 cleanTrades, uint64 shortfalls, uint256 worstGapBps, uint64 lastShortfallBlock))',
  'function isFlagged(address hook) view returns (bool)',
  'function proof(uint256 proofId) view returns ((address hook, bytes32 poolId, address trader, bool zeroForOne, uint128 amountIn, uint256 quoted, uint256 settled, uint64 blockNumber))',
  'function proofCount() view returns (uint256)',
])
