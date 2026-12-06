/**
 * ENS agent seats (deep ENS integration).
 *
 * Two named agents live directly under the root name:
 *
 *   canary.hookwatch.eth   watches swaps + files shortfall proofs
 *   trader.hookwatch.eth   routes only through hooks whose record is clean
 *
 * Each seat carries
 *   agent-context     ENSIP-26: what the agent does, its wallet, its mode
 *   agent-endpoint    ENSIP-26 endpoint (env override, empty when unset)
 *   url, description  human-facing metadata
 *   agent-id          the ERC-8004 id this seat links to (idempotency helper)
 *   agent-registration[<registry>][<agentId>] = "1"
 *                     ENSIP-25 link to the ERC-8004 identity; written in the
 *                     spec's ERC-7930 form and in the plain-address form.
 *
 * The seat's ETH address record points at the agent wallet (CANARY_ADDRESS /
 * TRADER_ADDRESS, default: the live wallet).
 */
import { getAddress, type Address } from 'viem'
import { ERC8004, ETHERSCAN_TX, HOOKRADAR_MCP_URL, HOOKWATCH_URL, RECORD_KEYS } from './config'
import { permissionedRegistryAbi } from './abis'
import { registerLabel, readText, setRecordsIfChanged, setResolver, type TxContext } from './ensv2'
import { ensureIdentity, type IdentityResult } from './erc8004'
import { loadPoolsDeployment, poolsRecord, rootAgentContext, type PoolsDeployment } from './records'

export interface SeatDefinition {
  label: 'canary' | 'trader'
  title: string
  role: string
  mode: string
  description: string
  addressEnv: string
  endpointEnv: string
  urlEnv: string
  agentIdEnv: string
}

export const SEATS: readonly SeatDefinition[] = [
  {
    label: 'canary',
    title: 'Hook Radar Canary',
    role: 'trades through Hook Radar in Report mode, detects a hook that settled below its own quote, and files the ShortfallProof that flags it',
    mode: 'watch + report (Hook Radar Report mode)',
    description:
      'Canary agent for Hook Radar: proves a hook paid less than quoted on a real trade and files the on-chain shortfall report.',
    addressEnv: 'CANARY_ADDRESS',
    endpointEnv: 'CANARY_AGENT_ENDPOINT',
    urlEnv: 'CANARY_URL',
    agentIdEnv: 'CANARY_AGENT_ID',
  },
  {
    label: 'trader',
    title: 'Hook Radar Trader',
    role: 'resolves the target hook ENS name before every swap, refuses hooks whose hookwatch.status is "flagged", and routes only through clean hooks',
    mode: 'route + refuse (Hook Radar Protect mode)',
    description:
      'Trader agent for Hook Radar: one ENS lookup per hook before routing; flagged hooks are refused, clean hooks may be used.',
    addressEnv: 'TRADER_ADDRESS',
    endpointEnv: 'TRADER_AGENT_ENDPOINT',
    urlEnv: 'TRADER_URL',
    agentIdEnv: 'TRADER_AGENT_ID',
  },
] as const

export function seatName(label: string, rootName: string): string {
  return `${label.toLowerCase()}.${rootName.toLowerCase()}`
}

/**
 * ERC-7930 interoperable address for an EVM contract (ENSIP-25 requires it).
 * Layout: version(2) chainType(2) chainRefLen(1) chainRef(n) addressLen(1) address(20).
 */
export function erc7930Address(chainId: number, address: Address): `0x${string}` {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error(`invalid chain id: ${chainId}`)
  const chainRef = chainId.toString(16)
  const padded = chainRef.length % 2 === 0 ? chainRef : `0${chainRef}`
  const length = (padded.length / 2).toString(16).padStart(2, '0')
  return `0x0001` + `0000` + length + padded + '14' + address.slice(2).toLowerCase()
}

export type RegistrationFormat = 'erc7930' | 'address'

/** ENSIP-25 parameterised text-record key. */
export function agentRegistrationKey(
  registry: Address,
  agentId: bigint | number,
  format: RegistrationFormat = 'erc7930',
  chainId: number = ERC8004.chainId,
): string {
  const idPart = format === 'erc7930' ? erc7930Address(chainId, registry) : getAddress(registry)
  return `agent-registration[${idPart}][${agentId}]`
}

export interface SeatContextInput {
  def: SeatDefinition
  rootName: string
  hooksNamespace: string
  hookwatch: Address
  wallet: Address
  endpoint: string
  agentId: bigint | null
}

export function seatAgentContext(seat: SeatContextInput): string {
  const { def, rootName, hooksNamespace, hookwatch, wallet, endpoint, agentId } = seat
  const lines = [
    `# ${def.title} (ENSIP-26 agent seat)`,
    '',
    `what it does: ${def.role}`,
    `agent wallet: ${getAddress(wallet)}`,
    `mode: ${def.mode}`,
    '',
    `Hook Radar router: ${hookwatch} (chain ${ERC8004.chainId}, Ethereum Sepolia).`,
    `Look up any hook: <hook address lowercase, no 0x>.${hooksNamespace}, then read hookwatch.status.`,
    'Refuse to route through a hook whose hookwatch.status is "flagged".',
    `Root name: ${rootName}.`,
  ]
  if (endpoint) lines.push(`endpoint: ${endpoint}`)
  if (agentId != null) lines.push(`ERC-8004 identity: ${agentId} (registry ${ERC8004.identityRegistry}).`)
  return lines.join('\n')
}

export interface SeatRecordInput {
  def: SeatDefinition
  rootName: string
  hooksNamespace: string
  hookwatch: Address
  wallet: Address
  url: string
  endpoint: string
  agentId: bigint | null
  registry?: Address
}

export function seatRecords(input: SeatRecordInput): Record<string, string> {
  const registry = input.registry ?? ERC8004.identityRegistry
  const records: Record<string, string> = {
    [RECORD_KEYS.agentContext]: seatAgentContext(input),
    [RECORD_KEYS.agentEndpoint]: input.endpoint,
    [RECORD_KEYS.url]: input.url,
    [RECORD_KEYS.description]: input.def.description,
    [RECORD_KEYS.agentId]: input.agentId == null ? '' : input.agentId.toString(),
  }
  if (input.agentId != null) {
    records[agentRegistrationKey(registry, input.agentId, 'erc7930')] = '1'
    records[agentRegistrationKey(registry, input.agentId, 'address')] = '1'
  }
  return records
}

/** Root-name records that describe the router, the pools and how to read the watchlist. */
export function rootRecords(opts: {
  rootName: string
  hooksNamespace: string
  hookwatch: Address
  url?: string
  description?: string
  endpoint?: string
  /** Pools to publish (default: the deploy lane's deployments/11155111.json). */
  pools?: PoolsDeployment
}): Record<string, string> {
  return {
    [RECORD_KEYS.router]: getAddress(opts.hookwatch),
    [RECORD_KEYS.chain]: String(ERC8004.chainId),
    [RECORD_KEYS.pools]: poolsRecord(opts.pools ?? loadPoolsDeployment()),
    [RECORD_KEYS.url]: opts.url ?? HOOKWATCH_URL,
    [RECORD_KEYS.description]:
      opts.description ??
      'Hook Radar: on-chain proof of whether a Uniswap v4 hook paid what the Quoter promised. Every hook gets an ENS name with a clean/flagged record.',
    [RECORD_KEYS.agentContext]: rootAgentContext(opts.rootName, opts.hooksNamespace),
    [RECORD_KEYS.agentEndpoint]: opts.endpoint ?? HOOKRADAR_MCP_URL,
  }
}

export interface SeatOptions {
  ctx: TxContext
  /** Registry that holds direct subnames of the root name (the root subregistry). */
  registry: Address
  resolver: Address
  rootName: string
  hooksNamespace: string
  hookwatch: Address
  owner: Address
  /** Default agent wallet, used when CANARY_ADDRESS / TRADER_ADDRESS is unset. */
  defaultWallet: Address
  expiry: bigint
  /** ERC-8004 registry address override (tests). */
  identityRegistry?: Address
  /** Register/link an ERC-8004 identity (default true). */
  identity?: boolean
  /** Ids known from a deployment record; an ENS `agent-id` record wins for replays. */
  knownAgentIds?: Partial<Record<string, bigint>>
  log?: (message: string) => void
}

export interface SeatResult {
  label: string
  name: string
  address: Address
  tokenId: bigint
  agentId: bigint | null
  identity: IdentityResult | null
  records: Record<string, string>
  changed: boolean
}

function envAddress(name: string, fallback: Address): Address {
  const raw = process.env[name]
  if (!raw) return fallback
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) throw new Error(`${name} is not an address`)
  return getAddress(raw)
}

function envText(name: string): string | undefined {
  const raw = process.env[name]
  return raw && raw.trim() !== '' ? raw.trim() : undefined
}

function envAgentId(name: string): bigint | null {
  const raw = envText(name)
  if (!raw) return null
  if (!/^\d+$/.test(raw)) throw new Error(`${name} is not an integer agent id`)
  return BigInt(raw)
}

const parseAgentId = (value: string | null): bigint | null => {
  if (value == null || !/^\d+$/.test(value.trim())) return null
  return BigInt(value.trim())
}

/**
 * Idempotently register both agent seats and their records.
 *
 * Re-runs: the label is not re-registered, the ERC-8004 id comes from the ENS
 * `agent-id` record (or CANARY_AGENT_ID / TRADER_AGENT_ID), and unchanged text
 * records cost no transaction.
 */
export async function ensureSeats(opts: SeatOptions): Promise<SeatResult[]> {
  const log = opts.log ?? (() => {})
  const registryAddress = opts.identityRegistry ?? ERC8004.identityRegistry
  const out: SeatResult[] = []
  const usedAgentIds = new Set<bigint>()

  for (const def of SEATS) {
    const name = seatName(def.label, opts.rootName)
    const wallet = envAddress(def.addressEnv, opts.defaultWallet)
    const url = envText(def.urlEnv) ?? `${HOOKWATCH_URL}/agents/${def.label}`
    const endpoint = envText(def.endpointEnv) ?? ''

    const tokenId = await opts.ctx.client.readContract({
      address: opts.registry,
      abi: permissionedRegistryAbi,
      functionName: 'findTokenId',
      args: [def.label],
    })
    const status = await opts.ctx.client.readContract({
      address: opts.registry,
      abi: permissionedRegistryAbi,
      functionName: 'getStatus',
      args: [tokenId],
    })
    if (status === 0) {
      await registerLabel(opts.ctx, opts.registry, def.label, {
        owner: opts.owner,
        resolver: opts.resolver,
        expiry: opts.expiry,
      })
      log(`[seats] registered ${name} (token ${tokenId})`)
    } else {
      const currentResolver = await opts.ctx.client.readContract({
        address: opts.registry,
        abi: permissionedRegistryAbi,
        functionName: 'getResolver',
        args: [def.label],
      })
      if (currentResolver.toLowerCase() !== opts.resolver.toLowerCase()) {
        await setResolver(opts.ctx, opts.registry, tokenId, opts.resolver)
        log(`[seats] pointed ${name} at resolver ${opts.resolver}`)
      } else {
        log(`[seats] ${name} already registered (token ${tokenId})`)
      }
    }

    const onEns = parseAgentId(await readText(opts.ctx.client, name, RECORD_KEYS.agentId))
    const known = envAgentId(def.agentIdEnv) ?? opts.knownAgentIds?.[def.label] ?? onEns

    let identity: IdentityResult | null = null
    let agentId: bigint | null = known
    if (opts.identity !== false) {
      identity = await ensureIdentity({
        client: opts.ctx.client,
        wallet: opts.ctx.wallet,
        registry: registryAddress,
        agentURI: endpoint || url,
        knownAgentId: known,
        excludeAgentIds: usedAgentIds,
        log,
      })
      agentId = identity.agentId
      if (agentId != null) usedAgentIds.add(agentId)
      if (identity.status === 'unsupported' || identity.status === 'error') {
        log(`[seats] ${def.label}: ERC-8004 identity skipped (${identity.status}): ${identity.detail ?? ''}`)
      } else {
        log(`[seats] ${def.label}: ERC-8004 identity ${identity.agentId} (${identity.status})`)
      }
      if (identity.txHash) log(`[seats] ${def.label} ERC-8004 register: ${ETHERSCAN_TX(identity.txHash)}`)
    }

    const records = seatRecords({
      def,
      rootName: opts.rootName,
      hooksNamespace: opts.hooksNamespace,
      hookwatch: opts.hookwatch,
      wallet,
      url,
      endpoint,
      agentId,
      registry: registryAddress,
    })
    const hash = await setRecordsIfChanged(opts.ctx, opts.resolver, name, records, wallet)
    log(`[seats] ${name} records ${hash ? 'updated' : 'unchanged'}`)

    out.push({ label: def.label, name, address: wallet, tokenId, agentId, identity, records, changed: hash !== null })
  }

  return out
}
