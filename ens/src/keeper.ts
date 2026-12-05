/**
 * Hook Radar ENS keeper.
 *
 * OPTIONAL FALLBACK. Hook names are now computed live: HookStatusResolver
 * (`contracts/src/ens/HookStatusResolver.sol`) answers every hookwatch.* text
 * record from IHookWatch on each read, so nothing has to copy records into ENS
 * and records can never go stale. Run `bun src/liveResolver.ts` to deploy and
 * point the `hooks` subtree at it. This keeper still works for a static-mirror
 * fallback, but it is no longer required and its records are only as fresh as
 * the last run.
 *
 * Reads the on-chain Hook Radar record for every hook in `hooksSeen()` and
 * mirrors it into ENS under `<hook>.hooks.hookwatch.eth`:
 *
 *   hookwatch.status          clean | flagged
 *   hookwatch.clean           guarded clean trades
 *   hookwatch.shortfalls      recorded shortfalls
 *   hookwatch.worst-gap-bps   worst (quoted - settled) / quoted, in bps
 *   hookwatch.last-proof      latest shortfall proof id for this hook ("" if none)
 *   agent-context             ENSIP-26 description of the record
 *
 * A hook is only written when its on-chain record differs from the text records
 * already published, so an unchanged hook costs no transactions.
 *
 * The keeper key only needs ROLE_SET_TEXT on the resolver (plus ROLE_REGISTRAR
 * on the hooks registry so a new hook can be given a subname token).
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { type Address } from 'viem'
import { getEnsText } from 'viem/ens'
import {
  DEPLOYMENTS_FILE,
  HOOKS_NAMESPACE,
  KEEPER_PRIVATE_KEY,
  RECORD_KEYS,
  REGISTRY_ROLE,
  RESOLVER_ROLE,
  RPC_URL,
  YEAR,
} from './config'
import { hookWatchAbi, permissionedRegistryAbi, permissionedResolverAbi, shortfallRecordedEvent } from './abis'
import { createEnsPublicClient, createEnsWalletClient } from './client'
import { readText, registerLabel, setTextRecords, type TxReporter } from './ensv2'
import { hookLabel, hookName } from './names'
import { CLEAN_GUARANTEE } from './records'

export interface EnsDeployment {
  chainId: number
  rpcUrl: string
  rootName: string
  rootRegistry: Address
  resolver: Address
  /** UserRegistry that holds the `hooks` entry under the root name. */
  hooksRegistry: Address
  /** UserRegistry that holds one reserved label per hook (the hooks subtree). */
  hookRegistry: Address
  hookwatch: Address
  owner: Address
  keeper: Address
}

export interface KeeperConfig extends EnsDeployment {
  privateKey: `0x${string}`
  universalResolver: Address
  /** Pretty-print every transaction (live mode links it to Etherscan). */
  onTx?: TxReporter
}

/** Read deployments.local.json (or ENS_DEPLOYMENTS), with env overrides. */
export function loadDeployment(file = DEPLOYMENTS_FILE): EnsDeployment {
  const path = resolve(process.cwd(), file)
  if (!existsSync(path)) {
    throw new Error(`deployment file not found: ${path} (run \`bun src/setup.ts\` first)`)
  }
  const json = JSON.parse(readFileSync(path, 'utf8')) as EnsDeployment
  return {
    ...json,
    rpcUrl: process.env.RPC_URL ?? json.rpcUrl ?? RPC_URL,
    hookwatch: (process.env.HOOKWATCH_ADDRESS as Address) ?? json.hookwatch,
    resolver: (process.env.ENS_RESOLVER as Address) ?? json.resolver,
    hooksRegistry: (process.env.ENS_HOOKS_REGISTRY as Address) ?? json.hooksRegistry,
    hookRegistry: (process.env.ENS_HOOK_REGISTRY as Address) ?? json.hookRegistry,
    rootName: (process.env.HOOKWATCH_ROOT ?? json.rootName).toLowerCase(),
  }
}

export function loadKeeperConfig(deployment = loadDeployment()): KeeperConfig {
  return {
    ...deployment,
    privateKey: (process.env.KEEPER_PRIVATE_KEY as `0x${string}`) ?? KEEPER_PRIVATE_KEY,
    universalResolver: '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe',
  }
}

export interface HookRecord {
  cleanTrades: bigint
  shortfalls: bigint
  worstGapBps: bigint
  lastShortfallBlock: bigint
}

export interface SyncedHook {
  hook: Address
  name: string
  status: 'clean' | 'flagged'
  records: Record<string, string>
  subnameTokenId: bigint
  resolver: Address
  /** True when this run wrote records; false when they already matched. */
  changed: boolean
}

export function statusFor(record: HookRecord): 'clean' | 'flagged' {
  return record.shortfalls > 0n ? 'flagged' : 'clean'
}

export function agentContext(hook: Address, name: string, status: string, record: HookRecord): string {
  return [
    `Hook Radar record for ${hook} (${name}).`,
    '',
    'Hook Radar is a Uniswap v4 swap router that proves, inside the same transaction, whether a',
    'hooked pool paid what the official v4 Quoter quoted at identical pre-swap state.',
    'quoted == settled means clean; settled < quoted is a recorded shortfall.',
    '',
    `status: ${status}`,
    `clean trades: ${record.cleanTrades}`,
    `shortfalls: ${record.shortfalls}`,
    `worst gap: ${record.worstGapBps} bps`,
    '',
    CLEAN_GUARANTEE,
    '',
    'Agents: read hookwatch.status (and the other hookwatch.* records on this name) before routing.',
    'Refuse to swap through a hook whose hookwatch.status is "flagged".',
    'Source of truth: IHookWatch.record(hook) on Ethereum Sepolia. See the hookwatch.eth root name.',
  ].join('\n')
}

/**
 * Block the keeper starts the ShortfallRecorded log scan from for this router.
 * HOOKWATCH_FROM_BLOCK overrides; it also caps the worst-case scan.
 */
function logFromBlock(hookwatch: Address): bigint {
  if (process.env.HOOKWATCH_FROM_BLOCK) return BigInt(process.env.HOOKWATCH_FROM_BLOCK)
  // Default to the router's deploy block from the repo deployment record (no proof can be
  // older), but only for that router: a fork or mock Hook Radar has its own history.
  try {
    const repo = JSON.parse(readFileSync(resolve(import.meta.dir, '../../deployments/11155111.json'), 'utf8')) as {
      deployBlock?: number | string
      hookWatch?: string
    }
    if (repo.deployBlock !== undefined && repo.hookWatch?.toLowerCase() === hookwatch.toLowerCase()) {
      return BigInt(repo.deployBlock)
    }
  } catch {
    // no deployment record: fall back to a full scan
  }
  return 0n
}
/**
 * RPCs cap eth_getLogs ranges (anvil here: 50k blocks), so scan back in chunks.
 * Lower HOOKWATCH_LOG_CHUNK if the provider has a smaller cap.
 */
const LOG_CHUNK = BigInt(process.env.HOOKWATCH_LOG_CHUNK ?? 50_000)

function isHistoryUnavailable(err: unknown): boolean {
  const e = err as { code?: unknown; details?: unknown; message?: unknown; shortMessage?: unknown }
  if (e?.code === 4444) return true
  const text = [e?.details, e?.shortMessage, e?.message].filter((v) => typeof v === 'string').join(' ')
  return /pruned history|history unavailable/i.test(text)
}

/**
 * Latest shortfall proof id for a hook, or null when it has no proof.
 *
 * `ShortfallRecorded` indexes both `proofId` and `hook`, so `getLogs` filtered
 * by the hook topic finds every proof for that hook, however old — no proof-id
 * scan and no 500-proof window. The scan walks blocks backwards a chunk at a
 * time and stops at the first chunk with logs, so a recent proof costs one call.
 * If the RPC refuses a chunk as pruned (an anvil fork only keeps the blocks
 * around its fork point) the chunk shrinks until it fits, then the scan stops:
 * history the node does not have cannot contain a proof either. Proof ids
 * increase, so the highest id found is the latest one.
 */
export async function findLastProof(
  client: ReturnType<typeof createEnsPublicClient>,
  hookwatch: Address,
  hook: Address,
): Promise<bigint | null> {
  const LOG_FROM_BLOCK = logFromBlock(hookwatch)
  const latest = await client.getBlockNumber()
  let to = latest
  let span = LOG_CHUNK

  while (to >= LOG_FROM_BLOCK) {
    const maxSpan = to - LOG_FROM_BLOCK + 1n
    const currentSpan = span > maxSpan ? maxSpan : span
    const from = to - currentSpan + 1n

    let logs
    try {
      logs = await client.getLogs({
        address: hookwatch,
        event: shortfallRecordedEvent,
        args: { hook },
        fromBlock: from,
        toBlock: to,
      })
    } catch (err) {
      if (!isHistoryUnavailable(err)) throw err
      if (currentSpan === 1n) break // nothing older this RPC can serve
      span = currentSpan / 2n || 1n
      continue
    }

    let proofId: bigint | null = null
    for (const log of logs) {
      const id = log.args.proofId
      if (id == null) continue
      if (proofId === null || id > proofId) proofId = id
    }
    if (proofId !== null) return proofId

    if (from === LOG_FROM_BLOCK) break
    to = from - 1n
    span = LOG_CHUNK
  }
  return null
}

/** Register the hook label in the hooks registry as a reserved entry (no owner). */
export async function ensureSubname(
  config: KeeperConfig,
  label: string,
  expiry: bigint,
): Promise<bigint> {
  const client = createEnsPublicClient(config.rpcUrl)
  const wallet = createEnsWalletClient(config.privateKey, config.rpcUrl)
  const ctx = { client, wallet, onTx: config.onTx }

  // findTokenId() returns the deterministic id even for an AVAILABLE label,
  // so existence must be checked with getStatus (0 = AVAILABLE, 1 = RESERVED,
  // 2 = REGISTERED).
  const tokenId = await client.readContract({
    address: config.hookRegistry,
    abi: permissionedRegistryAbi,
    functionName: 'findTokenId',
    args: [label],
  })
  const status = await client.readContract({
    address: config.hookRegistry,
    abi: permissionedRegistryAbi,
    functionName: 'getStatus',
    args: [tokenId],
  })
  if (status !== 0) return tokenId

  return registerLabel(ctx, config.hookRegistry, label, {
    resolver: config.resolver,
    expiry,
  })
}

export interface SyncOptions {
  /** Override the subname expiry (defaults to max(now + 5y, parent expiry)). */
  expiry?: bigint
  /** Skip writing records (only ensure the subname token exists). */
  records?: boolean
}

export async function syncHook(config: KeeperConfig, hook: Address, opts: SyncOptions = {}): Promise<SyncedHook> {
  const client = createEnsPublicClient(config.rpcUrl)
  const wallet = createEnsWalletClient(config.privateKey, config.rpcUrl)
  const ctx = { client, wallet, onTx: config.onTx }

  const record = (await client.readContract({
    address: config.hookwatch,
    abi: hookWatchAbi,
    functionName: 'record',
    args: [hook],
  })) as HookRecord

  const label = hookLabel(hook)
  const name = hookName(hook, HOOKS_NAMESPACE)

  const now = BigInt(Math.floor(Date.now() / 1000))
  const expiry = opts.expiry ?? now + 5n * YEAR

  const status = statusFor(record)
  // No proof means the empty text record, never proof id 0 (which is a real
  // proof belonging to some hook). Only a flagged hook can have a proof.
  const records: Record<string, string> = {
    [RECORD_KEYS.status]: status,
    [RECORD_KEYS.clean]: record.cleanTrades.toString(),
    [RECORD_KEYS.shortfalls]: record.shortfalls.toString(),
    [RECORD_KEYS.worstGapBps]: record.worstGapBps.toString(),
    [RECORD_KEYS.lastProof]: '',
    [RECORD_KEYS.agentContext]: agentContext(hook, name, status, record),
  }
  // The latest proof only changes when the shortfall count changes, so skip the
  // log scan when ENS already holds this shortfall count with a proof id.
  const known = opts.records === false ? {} : await readCurrentTexts(client, name, Object.keys(records))
  if (status === 'flagged') {
    const reuse = known[RECORD_KEYS.shortfalls] === records[RECORD_KEYS.shortfalls] && (known[RECORD_KEYS.lastProof] ?? '') !== ''
    const lastProof = reuse ? null : await findLastProof(client, config.hookwatch, hook)
    records[RECORD_KEYS.lastProof] = reuse ? known[RECORD_KEYS.lastProof]! : lastProof == null ? '' : lastProof.toString()
  }

  // Ensure-only mode: no record comparison, no record writes.
  if (opts.records === false) {
    const subnameTokenId = await ensureSubname(config, label, expiry)
    return { hook, name, status, records, subnameTokenId, resolver: config.resolver, changed: false }
  }

  // Read the current texts first. If they already mirror the on-chain record,
  // skip the subname registration and the multicall: an unchanged hook costs
  // zero transactions, so attacker-made hooks cannot make the keeper pay.
  const current = known
  const unchanged = Object.entries(records).every(([key, value]) => (current[key] ?? '') === value)
  if (unchanged) {
    const subnameTokenId = await client.readContract({
      address: config.hookRegistry,
      abi: permissionedRegistryAbi,
      functionName: 'findTokenId',
      args: [label],
    })
    return { hook, name, status, records, subnameTokenId, resolver: config.resolver, changed: false }
  }

  const subnameTokenId = await ensureSubname(config, label, expiry)
  await setTextRecords(ctx, config.resolver, name, records)
  return { hook, name, status, records, subnameTokenId, resolver: config.resolver, changed: true }
}

/** Read the text records the keeper would write, through the Universal Resolver. */
async function readCurrentTexts(
  client: ReturnType<typeof createEnsPublicClient>,
  name: string,
  keys: string[],
): Promise<Record<string, string | null>> {
  const values = await Promise.all(keys.map((key) => readText(client, name, key)))
  return Object.fromEntries(keys.map((key, i) => [key, values[i] ?? null]))
}

export interface SyncAllResult extends SyncedHook {
  hooksSeen: number
}

/** Mirror every hook in HookWatch.hooksSeen() into ENS. */
export async function syncAll(config: KeeperConfig, opts: SyncOptions = {}): Promise<SyncAllResult[]> {
  const client = createEnsPublicClient(config.rpcUrl)
  const hooks = (await client.readContract({
    address: config.hookwatch,
    abi: hookWatchAbi,
    functionName: 'hooksSeen',
  })) as Address[]

  const out: SyncAllResult[] = []
  for (const hook of hooks) {
    out.push({ ...(await syncHook(config, hook, opts)), hooksSeen: hooks.length })
  }
  return out
}

/** Verify the keeper's EAC grants: setText yes, everything dangerous no. */
export async function keeperRoles(config: KeeperConfig) {
  const client = createEnsPublicClient(config.rpcUrl)
  const [setText, setAddress, link, upgrade] = await Promise.all([
    client.readContract({
      address: config.resolver,
      abi: permissionedResolverAbi,
      functionName: 'hasRootRoles',
      args: [RESOLVER_ROLE.SET_TEXT, config.keeper],
    }),
    client.readContract({
      address: config.resolver,
      abi: permissionedResolverAbi,
      functionName: 'hasRootRoles',
      args: [RESOLVER_ROLE.SET_ADDRESS, config.keeper],
    }),
    client.readContract({
      address: config.resolver,
      abi: permissionedResolverAbi,
      functionName: 'hasRootRoles',
      args: [RESOLVER_ROLE.LINK, config.keeper],
    }),
    client.readContract({
      address: config.resolver,
      abi: permissionedResolverAbi,
      functionName: 'hasRootRoles',
      args: [RESOLVER_ROLE.UPGRADE, config.keeper],
    }),
  ])
  const registrar = await client.readContract({
    address: config.hookRegistry,
    abi: permissionedRegistryAbi,
    functionName: 'hasRootRoles',
    args: [REGISTRY_ROLE.REGISTRAR, config.keeper],
  })
  return { setText, setAddress, link, upgrade, registrar }
}

export async function readHookStatus(config: KeeperConfig, hook: Address): Promise<string | null> {
  return getEnsText(createEnsPublicClient(config.rpcUrl) as never, {
    name: hookName(hook, HOOKS_NAMESPACE),
    key: RECORD_KEYS.status,
    universalResolverAddress: config.universalResolver,
  })
}

async function main() {
  const config = loadKeeperConfig()
  const args = process.argv.slice(2)
  // Once HookStatusResolver answers hook names live, static records are dead weight, and a
  // subname registered with the old resolver would shadow the live wildcard. Refuse.
  const statusResolver = (config as { statusResolver?: string }).statusResolver
  if (statusResolver && !args.includes('--static')) {
    console.log(
      `[keeper] hook names are answered live by ${statusResolver}; nothing to sync (pass --static to force the old static records)`,
    )
    return
  }
  const hookArg = args.find((a) => /^0x[0-9a-fA-F]{40}$/.test(a)) as Address | undefined

  if (hookArg) {
    const result = await syncHook(config, hookArg)
    console.log(JSON.stringify(result, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2))
    return
  }

  const results = await syncAll(config)
  for (const result of results) {
    console.log(`${result.name}  status=${result.status}  token=${result.subnameTokenId}  changed=${result.changed}`)
    console.log(`  hookwatch.clean=${result.records[RECORD_KEYS.clean]} shortfalls=${result.records[RECORD_KEYS.shortfalls]} worstGapBps=${result.records[RECORD_KEYS.worstGapBps]} lastProof=${result.records[RECORD_KEYS.lastProof]}`)
  }
  const roles = await keeperRoles(config)
  console.log(
    `keeper roles: setText=${roles.setText} setAddress=${roles.setAddress} link=${roles.link} upgrade=${roles.upgrade} registrar=${roles.registrar}`,
  )
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
