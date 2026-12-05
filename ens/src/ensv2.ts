import {
  concat,
  decodeEventLog,
  encodeAbiParameters,
  getCreate2Address,
  encodeFunctionData,
  keccak256,
  namehash,
  parseEther,
  stringToHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from 'viem'
import { getEnsText, normalize } from 'viem/ens'
import { ALL_ROLES, ENS_SEPOLIA, RECORD_KEYS, YEAR } from './config'
import {
  erc20Abi,
  ethRegistrarAbi,
  permissionedRegistryAbi,
  permissionedResolverAbi,
  verifiableFactoryAbi,
} from './abis'
import { ensChain, rpc, type EnsClient, type EnsWallet } from './client'
import { dnsEncode } from './names'

const ZERO = zeroAddress as Address
const ZERO32 = zeroHash as Hex

export interface TxContext {
  client: EnsClient
  wallet: EnsWallet
}

/** On a fork, top up any account with anvil_setBalance (test keys only). */
export async function fund(client: EnsClient, address: Address, ether = '100') {
  await rpc(client, 'anvil_setBalance', [address, `0x${parseEther(ether).toString(16)}`])
}

/**
 * Sepolia now has EIP-7702 delegations on some well-known test addresses.
 * An EOA with delegation code is treated as a contract by ERC1155 receivers,
 * which makes ENSv2 registration fail with ERC1155InvalidReceiver. Clear it on
 * the local fork so anvil key 0 behaves like a plain EOA.
 */
export async function clearDelegation(client: EnsClient, address: Address) {
  const code = await client.getCode({ address })
  if (code && code !== '0x') await rpc(client, 'anvil_setCode', [address, '0x'])
}

/** Mint MockUSDC (Sepolia test token) to an account. */
export async function mintTestUsdc(ctx: TxContext, to: Address, amount = 10_000_000_000n) {
  const balance = await ctx.client.readContract({
    address: ENS_SEPOLIA.mockUSDC,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [to],
  })
  if (balance >= amount) return
  const hash = await ctx.wallet.client.writeContract({
    address: ENS_SEPOLIA.mockUSDC,
    abi: erc20Abi,
    functionName: 'mint',
    args: [to, amount - balance],
  })
  await ctx.client.waitForTransactionReceipt({ hash })
}

export async function increaseTime(client: EnsClient, seconds: number) {
  await rpc(client, 'evm_increaseTime', [seconds])
  await rpc(client, 'evm_mine', [])
}

/**
 * Deterministic proxy address, per docs.ens.domains/ensv2/verifiable-factory.
 * The factory's own predictProxyAddress() does not match its CREATE2 address,
 * so compute it from proxyLogic + keccak256(abi.encode(msg.sender, salt)).
 */
export async function predictProxy(ctx: TxContext, salt: bigint): Promise<Address> {
  const logic = await ctx.client.readContract({
    address: ENS_SEPOLIA.verifiableFactory,
    abi: verifiableFactoryAbi,
    functionName: 'proxyLogic',
  })
  const outerSalt = keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [ctx.wallet.account.address, salt]),
  )
  const initCode = concat([
    '0x3d604d80600a3d3981f3363d3d373d3d3d363d73' as const,
    logic,
    '0x5af43d82803e903d91602b57fd5bf3' as const,
    outerSalt,
  ])
  return getCreate2Address({
    from: ENS_SEPOLIA.verifiableFactory,
    salt: outerSalt,
    bytecodeHash: keccak256(initCode),
  })
}

/** Deploy an ENSv2 proxy through the VerifiableFactory and return its address. */
export async function deployProxy(ctx: TxContext, implementation: Address, salt: bigint, data: Hex): Promise<Address> {
  // Idempotent on a persistent fork: the address is deterministic.
  const predicted = await predictProxy(ctx, salt)
  const existing = await ctx.client.getCode({ address: predicted })
  if (existing && existing !== '0x') return predicted

  const hash = await ctx.wallet.client.writeContract({
    address: ENS_SEPOLIA.verifiableFactory,
    abi: verifiableFactoryAbi,
    functionName: 'deployProxy',
    args: [implementation, salt, data],
  })
  const receipt = await ctx.client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error('deployProxy reverted')
  for (const log of receipt.logs) {
    try {
      const event = decodeEventLog({ abi: verifiableFactoryAbi, data: log.data, topics: log.topics })
      if (event.eventName === 'ProxyDeployed') return event.args.proxyAddress
    } catch {
      // not our event
    }
  }
  throw new Error('ProxyDeployed event not found')
}

/** Docs salt scheme: keccak256(abi.encode(bytes32 tag, <key>, version)). */
function saltFor(tag: string, keyType: 'address' | 'bytes32', key: Address | Hex, version: bigint): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: 'bytes32' }, { type: keyType }, { type: 'uint256' }],
        [keccak256(stringToHex(tag)), key, version],
      ),
    ),
  )
}

/**
 * Deploy a per-account PermissionedResolver proxy.
 * Salt scheme from the docs: keccak256("OwnedResolver", owner, version) inside
 * the factory (which hashes `abi.encode(msg.sender, salt)` again).
 */
export async function deployResolver(ctx: TxContext, owner: Address, version = 0n): Promise<Address> {
  const salt = saltFor('OwnedResolver', 'address', owner, version)
  const data = encodeFunctionData({
    abi: permissionedResolverAbi,
    functionName: 'initialize',
    args: [[{ account: owner, roleBitmap: ALL_ROLES }], []],
  })
  return deployProxy(ctx, ENS_SEPOLIA.permissionedResolverImpl, salt, data)
}

/**
 * Deploy a per-name UserRegistry proxy (subname registry).
 * Salt scheme: keccak256("UserRegistry", namehash(parentName), version).
 */
export async function deployUserRegistry(
  ctx: TxContext,
  owner: Address,
  parentName: string,
  version = 0n,
): Promise<Address> {
  const salt = saltFor('UserRegistry', 'bytes32', namehash(parentName), version)
  const data = encodeFunctionData({
    abi: permissionedRegistryAbi,
    functionName: 'initialize',
    args: [[{ account: owner, roleBitmap: ALL_ROLES }]],
  })
  return deployProxy(ctx, ENS_SEPOLIA.userRegistryImpl, salt, data)
}

export interface RegisterEthNameParams {
  label: string
  owner: Address
  resolver: Address
  subregistry?: Address
  duration?: bigint
  paymentToken?: Address
}

/** Register `<label>.eth` through the ENSv2 ETHRegistrar (commit / wait / reveal). */
export async function registerEthName(ctx: TxContext, params: RegisterEthNameParams): Promise<bigint> {
  const {
    label,
    owner,
    resolver,
    subregistry = ZERO,
    duration = YEAR,
    paymentToken = ENS_SEPOLIA.mockUSDC,
  } = params

  const available = await ctx.client.readContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'isAvailable',
    args: [label],
  })
  if (!available) throw new Error(`${label}.eth is not available`)

  const secret = keccak256(stringToHex(crypto.randomUUID()))
  const commitment = await ctx.client.readContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'makeCommitment',
    args: [label, owner, secret, subregistry, resolver, duration, ZERO32],
  })

  const commitHash = await ctx.wallet.client.writeContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'commit',
    args: [commitment],
  })
  await ctx.client.waitForTransactionReceipt({ hash: commitHash })

  const minAge = await ctx.client.readContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'MIN_COMMITMENT_AGE',
  })
  await increaseTime(ctx.client, Number(minAge) + 1)

  const [base, premium] = await ctx.client.readContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'getRegisterPrice',
    args: [label, duration, paymentToken],
  })
  const price = base + premium
  if (price > 0n) {
    const approve = await ctx.wallet.client.writeContract({
      address: paymentToken,
      abi: erc20Abi,
      functionName: 'approve',
      args: [ENS_SEPOLIA.ethRegistrar, price],
    })
    await ctx.client.waitForTransactionReceipt({ hash: approve })
  }

  const hash = await ctx.wallet.client.writeContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'register',
    args: [label, owner, secret, subregistry, resolver, duration, paymentToken, ZERO32],
  })
  const receipt = await ctx.client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error('register reverted')
  for (const log of receipt.logs) {
    try {
      const event = decodeEventLog({ abi: ethRegistrarAbi, data: log.data, topics: log.topics })
      if (event.eventName === 'NameRegistered') return event.args.tokenId
    } catch {
      // not our event
    }
  }
  throw new Error('NameRegistered event not found')
}

/** Register (owner = 0) or reserve a label in a PermissionedRegistry. */
export async function registerLabel(
  ctx: TxContext,
  registry: Address,
  label: string,
  opts: { owner?: Address; resolver?: Address; subregistry?: Address; roleBitmap?: bigint; expiry: bigint },
): Promise<bigint> {
  const owner = opts.owner ?? ZERO
  const roleBitmap = owner === ZERO ? 0n : (opts.roleBitmap ?? 0n)
  const hash = await ctx.wallet.client.writeContract({
    address: registry,
    abi: permissionedRegistryAbi,
    functionName: 'register',
    args: [label, owner, opts.subregistry ?? ZERO, opts.resolver ?? ZERO, roleBitmap, opts.expiry],
  })
  const receipt = await ctx.client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`register(${label}) reverted`)
  for (const log of receipt.logs) {
    try {
      const event = decodeEventLog({ abi: permissionedRegistryAbi, data: log.data, topics: log.topics })
      if (event.eventName === 'LabelRegistered' || event.eventName === 'LabelReserved') return event.args.tokenId
    } catch {
      // not our event
    }
  }
  throw new Error(`registration event not found for ${label}`)
}

export async function setSubregistry(ctx: TxContext, registry: Address, anyId: bigint, subregistry: Address) {
  const hash = await ctx.wallet.client.writeContract({
    address: registry,
    abi: permissionedRegistryAbi,
    functionName: 'setSubregistry',
    args: [anyId, subregistry],
  })
  const receipt = await ctx.client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error('setSubregistry reverted')
}

/** Write several text records in one resolver.multicall transaction. */
export async function setTextRecords(
  ctx: TxContext,
  resolver: Address,
  name: string,
  records: Record<string, string>,
) {
  const dnsName = dnsEncode(normalize(name))
  const calls = Object.entries(records).map(([key, value]) =>
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: 'setText', args: [dnsName, key, value] }),
  )
  const hash =
    calls.length === 1
      ? await ctx.wallet.client.writeContract({
          address: resolver,
          abi: permissionedResolverAbi,
          functionName: 'setText',
          args: [dnsName, Object.keys(records)[0]!, Object.values(records)[0]!],
        })
      : await ctx.wallet.client.writeContract({
          address: resolver,
          abi: permissionedResolverAbi,
          functionName: 'multicall',
          args: [calls],
        })
  const receipt = await ctx.client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error('setText/multicall reverted')
  return hash
}

/** Read a text record through the Universal Resolver (ENSIP-10 wildcard aware). */
export function readText(client: EnsClient, name: string, key: string): Promise<string | null> {
  return getEnsText(client as never, {
    name: normalize(name),
    key,
    universalResolverAddress: ENS_SEPOLIA.universalResolver,
  })
}

export function chainFor(rpcUrl: string) {
  return ensChain(rpcUrl)
}

// Re-exported for callers that want the ENSIP-26 key names.
export { RECORD_KEYS }
