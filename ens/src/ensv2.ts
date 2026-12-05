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
import { getEnsAddress, getEnsText, normalize } from 'viem/ens'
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

/** Called with every transaction this process sends (live mode prints links). */
export type TxReporter = (hash: Hex, label: string) => void

export interface TxContext {
  client: EnsClient
  wallet: EnsWallet
  /**
   * True only on a local fork: permits the anvil_* / evm_* helpers (fund,
   * clearDelegation, evm_increaseTime). Live mode never sets this.
   */
  anvil?: boolean
  onTx?: TxReporter
}

function note(ctx: TxContext, label: string, hash: Hex) {
  ctx.onTx?.(hash, label)
}

/** On a fork, top up any account with anvil_setBalance (test keys only). */
export async function fund(client: EnsClient, address: Address, ether = '100') {
  await rpc(client, 'anvil_setBalance', [address, `0x${parseEther(ether).toString(16)}`])
}

/** True when the fork-only anvil helpers are allowed in this context. */
export function anvilAllowed(ctx: TxContext): boolean {
  return ctx.anvil === true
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

/** Mint MockUSDC (Sepolia test token, public mint) to an account. */
export async function mintTestUsdc(ctx: TxContext, to: Address, amount = 10_000_000_000n): Promise<Hex | null> {
  const balance = await ctx.client.readContract({
    address: ENS_SEPOLIA.mockUSDC,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [to],
  })
  if (balance >= amount) return null
  const hash = await ctx.wallet.client.writeContract({
    address: ENS_SEPOLIA.mockUSDC,
    abi: erc20Abi,
    functionName: 'mint',
    args: [to, amount - balance],
  })
  await ctx.client.waitForTransactionReceipt({ hash })
  note(ctx, 'MockUSDC.mint', hash)
  return hash
}

export async function increaseTime(client: EnsClient, seconds: number) {
  await rpc(client, 'evm_increaseTime', [seconds])
  await rpc(client, 'evm_mine', [])
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Real-time wait for the registrar's MIN_COMMITMENT_AGE. Used on a live network
 * (no evm_increaseTime): polls `commitmentAt` and the latest block timestamp and
 * prints a countdown, then returns when the commitment can be revealed.
 */
export async function waitForCommitmentAge(
  client: EnsClient,
  commitment: Hex,
  minAge: bigint,
  log: (message: string) => void = () => {},
): Promise<void> {
  // We only get here right after our commit mined, but a load-balanced public RPC can
  // answer from a node that has not seen it yet (commitmentAt = 0). Poll until it shows.
  let committedAt = 0n
  for (let i = 0; i < 30 && committedAt === 0n; i++) {
    committedAt = await client.readContract({
      address: ENS_SEPOLIA.ethRegistrar,
      abi: ethRegistrarAbi,
      functionName: 'commitmentAt',
      args: [commitment],
    })
    if (committedAt === 0n) await sleep(2000)
  }
  if (committedAt === 0n) throw new Error('commitment not visible on the RPC after 60s')

  // The registrar requires block.timestamp > commitmentAt + MIN_COMMITMENT_AGE
  // (exactly minAge later still reverts). Wait for a *block* to pass that point:
  // on a live chain blocks arrive every ~12s, and the chain timestamp drives the
  // countdown, so a reveal cannot be sent early.
  const target = committedAt + minAge + 1n
  for (;;) {
    const block = await client.getBlock({ blockTag: 'latest' })
    if (block.timestamp >= target) return

    const remaining = target > block.timestamp ? target - block.timestamp : 1n
    const shown = remaining > 60n ? `${remaining / 60n}m ${remaining % 60n}s` : `${remaining}s`
    log(`waiting for MIN_COMMITMENT_AGE: ${shown} left`)
    await sleep(Number(remaining > 5n ? 5n : remaining) * 1000 + 250)
  }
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
  note(ctx, 'VerifiableFactory.deployProxy', hash)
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
  note(ctx, `${label}.eth commit`, commitHash)

  const minAge = await ctx.client.readContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'MIN_COMMITMENT_AGE',
  })
  if (anvilAllowed(ctx)) {
    // Test fork only: jump the clock instead of sleeping 60s.
    await increaseTime(ctx.client, Number(minAge) + 1)
  } else {
    await waitForCommitmentAge(ctx.client, commitment, minAge, (m) => console.log(`[ens] ${m}`))
  }

  const [base, premium] = await ctx.client.readContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'getRegisterPrice',
    args: [label, duration, paymentToken],
  })
  const price = base + premium
  if (price > 0n) {
    // Skip an unchanged allowance so a re-run does not send a pointless approve.
    const allowance = await ctx.client.readContract({
      address: paymentToken,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [ctx.wallet.account.address, ENS_SEPOLIA.ethRegistrar],
    })
    if (allowance < price) {
      const approve = await ctx.wallet.client.writeContract({
        address: paymentToken,
        abi: erc20Abi,
        functionName: 'approve',
        args: [ENS_SEPOLIA.ethRegistrar, price],
      })
      await ctx.client.waitForTransactionReceipt({ hash: approve })
      note(ctx, `${label}.eth approve USDC`, approve)
    }
  }

  const hash = await ctx.wallet.client.writeContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'register',
    args: [label, owner, secret, subregistry, resolver, duration, paymentToken, ZERO32],
  })
  const receipt = await ctx.client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error('register reverted')
  note(ctx, `${label}.eth register`, hash)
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
  note(ctx, `register ${label}`, hash)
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
  note(ctx, 'registry.setSubregistry', hash)
}

/** Point an existing token at a resolver (owner needs SET_RESOLVER). */
export async function setResolver(ctx: TxContext, registry: Address, anyId: bigint, resolver: Address) {
  const hash = await ctx.wallet.client.writeContract({
    address: registry,
    abi: permissionedRegistryAbi,
    functionName: 'setResolver',
    args: [anyId, resolver],
  })
  const receipt = await ctx.client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error('setResolver reverted')
  note(ctx, 'registry.setResolver', hash)
}

/** Write several text records in one resolver.multicall transaction. */
export async function setTextRecords(
  ctx: TxContext,
  resolver: Address,
  name: string,
  records: Record<string, string>,
): Promise<Hex> {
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
  note(ctx, `setText ${name}`, hash)
  return hash
}

/**
 * Write the ETH address record for a name. PermissionedResolver takes the
 * DNS-encoded name and an opaque address blob (coinType 60).
 */
export async function setAddressRecord(
  ctx: TxContext,
  resolver: Address,
  name: string,
  address: Address,
): Promise<Hex> {
  const dnsName = dnsEncode(normalize(name))
  const hash = await ctx.wallet.client.writeContract({
    address: resolver,
    abi: permissionedResolverAbi,
    functionName: 'setAddress',
    args: [dnsName, 60n, address],
  })
  const receipt = await ctx.client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`setAddress(${name}) reverted`)
  note(ctx, `setAddress ${name}`, hash)
  return hash
}

/** Read the ETH address record through the Universal Resolver. */
export async function readAddress(client: EnsClient, name: string): Promise<Address | null> {
  const resolved = await getEnsAddress(client as never, {
    name: normalize(name),
    universalResolverAddress: ENS_SEPOLIA.universalResolver,
  })
  return resolved ?? null
}

/**
 * Live-mode idempotent write: read every record first and only send a
 * multicall for the keys that differ. Returns null when nothing changed.
 * Empty values count as "already empty" when the record is absent.
 */
export async function setRecordsIfChanged(
  ctx: TxContext,
  resolver: Address,
  name: string,
  records: Record<string, string>,
  address?: Address,
): Promise<Hex | null> {
  const keys = Object.keys(records)
  const [currentTexts, currentAddress] = await Promise.all([
    Promise.all(keys.map((key) => readText(ctx.client, name, key))),
    address ? readAddress(ctx.client, name) : Promise.resolve(null),
  ])

  const changed = Object.entries(records).filter(([key, value], i) => (currentTexts[i] ?? '') !== value)
  const addressChanged = address ? (currentAddress?.toLowerCase() ?? '') !== address.toLowerCase() : false
  if (changed.length === 0 && !addressChanged) return null

  const dnsName = dnsEncode(normalize(name))
  const calls: Hex[] = changed.map(([key, value]) =>
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: 'setText', args: [dnsName, key, value] }),
  )
  if (addressChanged && address) {
    calls.push(
      encodeFunctionData({
        abi: permissionedResolverAbi,
        functionName: 'setAddress',
        args: [dnsName, 60n, address],
      }),
    )
  }

  const hash = await ctx.wallet.client.writeContract({
    address: resolver,
    abi: permissionedResolverAbi,
    functionName: 'multicall',
    args: [calls],
  })
  const receipt = await ctx.client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`setRecords(${name}) reverted`)
  note(ctx, `update ${name}`, hash)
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
