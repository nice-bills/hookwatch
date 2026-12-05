/**
 * ERC-8004 Identity Registry helpers for the ENS agent seats.
 *
 * The registry is an ERC-721 (`AgentIdentity` / `AGENT`) with three register
 * variants. We probe the deployed bytecode at run time instead of trusting a
 * hard-coded ABI: `register(string)` is tried first, then `register()`. If none
 * works the seat is still registered; the ENSIP-25 link is simply skipped and
 * the reason is printed (task requirement: document and skip, never fail).
 */
import { decodeEventLog, encodeFunctionData, getAddress, type Address, type Hex } from 'viem'
import {
  erc8004ReadAbi,
  erc8004RegisterNoArgAbi,
  erc8004RegisterUriAbi,
  registeredEvent,
} from './abis'
import type { EnsClient, EnsWallet } from './client'

const short = (err: unknown): string => {
  const e = err as { shortMessage?: string; message?: string }
  return (e?.shortMessage ?? e?.message ?? String(err)).slice(0, 240)
}

export interface IdentityProbe {
  deployed: boolean
  registerUri: boolean
  registerNoArg: boolean
  detail?: string
}

/** eth_call the register variants to see which ABI this registry implements. */
export async function probeIdentityRegistry(
  client: EnsClient,
  registry: Address,
  account: Address,
): Promise<IdentityProbe> {
  const code = await client.getCode({ address: registry })
  if (!code || code === '0x') {
    return { deployed: false, registerUri: false, registerNoArg: false, detail: `no code at ${registry}` }
  }

  let detail: string | undefined
  try {
    await client.call({
      account,
      to: registry,
      data: encodeFunctionData({ abi: erc8004RegisterUriAbi, functionName: 'register', args: [''] }),
    })
    return { deployed: true, registerUri: true, registerNoArg: false }
  } catch (err) {
    detail = short(err)
  }

  try {
    await client.call({
      account,
      to: registry,
      data: encodeFunctionData({ abi: erc8004RegisterNoArgAbi, functionName: 'register' }),
    })
    return { deployed: true, registerUri: false, registerNoArg: true, detail }
  } catch (err) {
    return { deployed: true, registerUri: false, registerNoArg: false, detail: short(err) }
  }
}

/**
 * Highest agentId the registry has emitted for this owner, or null.
 *
 * `Registered(uint256 indexed agentId, string agentURI, address indexed owner)`
 * filters by owner, so a wallet that already has a seat is found without a
 * local state file. Pruned-history RPCs (an anvil fork) fall back to a recent
 * window; a record on the ENS name is the primary idempotency key anyway.
 */
export async function findRegisteredAgent(
  client: EnsClient,
  registry: Address,
  owner: Address,
  exclude: Set<bigint> = new Set(),
): Promise<bigint | null> {
  const collect = async (fromBlock: bigint, toBlock: bigint): Promise<bigint | null> => {
    const logs = await client.getLogs({ address: registry, event: registeredEvent, args: { owner }, fromBlock, toBlock })
    let best: bigint | null = null
    for (const log of logs) {
      const id = log.args.agentId
      if (id == null || exclude.has(id)) continue
      if (best === null || id > best) best = id
    }
    return best
  }

  try {
    const latest = await client.getBlockNumber()
    const found = await collect(0n, latest)
    if (found !== null) return found
  } catch {
    // Full-history getLogs is commonly unavailable on a fork; try recent chunks.
  }

  try {
    let to = await client.getBlockNumber()
    for (let i = 0; i < 4 && to > 0n; i++) {
      const from = to > 50_000n ? to - 50_000n : 0n
      const found = await collect(from, to)
      if (found !== null) return found
      if (from === 0n) break
      to = from
    }
  } catch {
    // no history: the caller will register a fresh identity
  }
  return null
}

export interface IdentityResult {
  registry: Address
  agentId: bigint | null
  status: 'existing' | 'registered' | 'unsupported' | 'error'
  detail?: string
  txHash?: Hex
}

export interface EnsureIdentityOptions {
  client: EnsClient
  wallet: EnsWallet
  registry: Address
  /** Metadata URI for register(string); the empty string uses register() when needed. */
  agentURI?: string
  /** An id read from the seat's ENS `agent-id` record. */
  knownAgentId?: bigint | null
  /** Ids already used by the other seat in this run (each seat gets its own). */
  excludeAgentIds?: Set<bigint>
  log?: (message: string) => void
}

async function isOwner(client: EnsClient, registry: Address, agentId: bigint, owner: Address): Promise<boolean> {
  try {
    const actual = await client.readContract({
      address: registry,
      abi: erc8004ReadAbi,
      functionName: 'ownerOf',
      args: [agentId],
    })
    return getAddress(actual) === getAddress(owner)
  } catch {
    return false
  }
}

/**
 * Reuse the seat's identity when possible, otherwise register one.
 * Never throws: an unsupported registry is reported and the ENSIP-25 record is
 * skipped by the caller.
 */
export async function ensureIdentity(opts: EnsureIdentityOptions): Promise<IdentityResult> {
  const { client, wallet, registry } = opts
  const owner = wallet.account.address
  const agentURI = opts.agentURI ?? ''

  if (opts.knownAgentId != null && (await isOwner(client, registry, opts.knownAgentId, owner))) {
    return { registry, agentId: opts.knownAgentId, status: 'existing' }
  }

  const discovered = await findRegisteredAgent(client, registry, owner, opts.excludeAgentIds ?? new Set())
  if (discovered !== null && (await isOwner(client, registry, discovered, owner))) {
    return { registry, agentId: discovered, status: 'existing' }
  }

  const probe = await probeIdentityRegistry(client, registry, owner)
  if (!probe.deployed || (!probe.registerUri && !probe.registerNoArg)) {
    return {
      registry,
      agentId: null,
      status: 'unsupported',
      detail: probe.detail ?? (probe.deployed ? 'no register() variant worked' : 'registry has no code'),
    }
  }

  try {
    const hash = probe.registerUri
      ? await wallet.client.writeContract({
          address: registry,
          abi: erc8004RegisterUriAbi,
          functionName: 'register',
          args: [agentURI],
        })
      : await wallet.client.writeContract({
          address: registry,
          abi: erc8004RegisterNoArgAbi,
          functionName: 'register',
        })
    const receipt = await client.waitForTransactionReceipt({ hash })
    if (receipt.status !== 'success') throw new Error('register reverted')

    for (const log of receipt.logs) {
      try {
        const event = decodeEventLog({ abi: [registeredEvent], data: log.data, topics: log.topics })
        if (event.eventName === 'Registered' && getAddress(event.args.owner) === getAddress(owner)) {
          return { registry, agentId: event.args.agentId, status: 'registered', txHash: hash }
        }
      } catch {
        // not the Registered event
      }
    }

    const after = await findRegisteredAgent(client, registry, owner, opts.excludeAgentIds ?? new Set())
    if (after !== null) return { registry, agentId: after, status: 'registered', txHash: hash }
    return {
      registry,
      agentId: null,
      status: 'error',
      detail: 'registered but no Registered event/agentId found',
      txHash: hash,
    }
  } catch (err) {
    return { registry, agentId: null, status: 'error', detail: short(err) }
  }
}
