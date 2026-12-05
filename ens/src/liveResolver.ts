/**
 * Deploy the live ENS resolver and point hook names at it.
 *
 *   Live (the project manager runs this; never from CI):
 *     RPC_URL=https://sepolia.gateway.tenderly.co \
 *     HOOKWATCH_KEY_FILE=/secure/path/sepolia.key \
 *     bun src/liveResolver.ts
 *
 *   Fork (spike / tests; anvil only):
 *     anvil --fork-url https://sepolia.gateway.tenderly.co --fork-block-number <recent> --port 8551
 *     RPC_URL=http://127.0.0.1:8551 bun src/liveResolver.ts --fork [--mutate]
 *
 * Why this exists: HookStatusResolver answers `<hook>.hooks.hookwatch.eth` records
 * from IHookWatch on every read, so no keeper has to copy records into ENS. Two
 * ENSv2 entries must point at it:
 *   - the `hooks` label in the hooks registry (resolver inherited by every
 *     unregistered hook label), and
 *   - every already-registered hook label (its own resolver shadows the parent).
 *
 * Live mode refuses any chain other than Sepolia (11155111). Fork mode impersonates
 * the owner recorded in ens/deployments.live.json and refuses a non-local RPC.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { getAddress, parseEther, toHex, type Address, type Chain, type Hex } from 'viem'
import { createWalletClient, http } from 'viem'
import { getEnsAddress, getEnsText } from 'viem/ens'
import { ENS_SEPOLIA, HOOKS_NAMESPACE, LIVE_DEPLOYMENTS_FILE, RECORD_KEYS } from './config'
import {
  hookStatusResolverAbi,
  hookWatchAbi,
  permissionedRegistryAbi,
} from './abis'
import { createEnsPublicClient, createEnsWalletClient, ensChain, rpc, type EnsClient, type EnsWallet } from './client'
import { readPrivateKeyFile } from './live'
import { setResolver, type TxContext, type TxReporter } from './ensv2'
import { hookLabel, hookName } from './names'

const LANE_ROOT = resolve(import.meta.dir, '..')
const REPO_ROOT = resolve(LANE_ROOT, '..')
const ARTIFACT = process.env.HOOKWATCH_RESOLVER_ARTIFACT
  ?? resolve(REPO_ROOT, 'out/HookStatusResolver.sol/HookStatusResolver.json')
const SOURCE = resolve(REPO_ROOT, 'contracts/src/ens/HookStatusResolver.sol')
export const REPO_DEPLOYMENT_FILE = resolve(REPO_ROOT, 'deployments/11155111.json')

export interface ResolverDeployment {
  chainId: number
  rootName: string
  hooksRegistry: Address
  hookRegistry: Address
  hookwatch: Address
  owner: Address
  /** PermissionedResolver still used by the optional keeper. */
  resolver?: Address
  /** Address of the live HookStatusResolver, once deployed. */
  statusResolver?: Address
}

export interface PointResult {
  hooksLabel: string
  hooksTokenId: bigint
  hooksResolver: Address
  hookNames: { hook: Address; name: string; tokenId: bigint; resolver: Address }[]
  changed: number
}

function forgeBinary(): string {
  if (process.env.FORGE_BIN) return process.env.FORGE_BIN
  const foundry = `${homedir()}/.foundry/bin/forge`
  return existsSync(foundry) ? foundry : 'forge'
}

/** Compile contracts/src (where HookStatusResolver lives) when the artifact is stale. */
export function buildResolverArtifact(): string {
  const stale =
    !existsSync(ARTIFACT) ||
    process.env.FORCE_BUILD === '1' ||
    (existsSync(SOURCE) && statSync(SOURCE).mtimeMs > statSync(ARTIFACT).mtimeMs)
  if (stale) {
    execFileSync(forgeBinary(), ['build'], { cwd: REPO_ROOT, stdio: 'pipe' })
  }
  return ARTIFACT
}

export function loadResolverDeployment(
  file = LIVE_DEPLOYMENTS_FILE,
  opts: { envOverrides?: boolean } = {},
): ResolverDeployment {
  // Live runs take addresses from the file only: a HOOKWATCH_ADDRESS left over from a
  // fork run must never repoint real Sepolia names at a fork contract.
  const env = opts.envOverrides === false ? {} : process.env
  const path = resolve(process.cwd(), file)
  if (!existsSync(path)) throw new Error(`deployment file not found: ${path}`)
  const json = JSON.parse(readFileSync(path, 'utf8')) as Partial<ResolverDeployment>
  const missing = (['rootName', 'hooksRegistry', 'hookRegistry', 'hookwatch', 'owner'] as const).filter(
    (key) => typeof json[key] !== 'string',
  )
  if (missing.length > 0) throw new Error(`${path} is missing ${missing.join(', ')}`)
  return {
    chainId: json.chainId ?? ENS_SEPOLIA.chainId,
    rootName: (env.HOOKWATCH_ROOT ?? json.rootName!).toLowerCase(),
    hooksRegistry: (env.ENS_HOOKS_REGISTRY as Address) ?? json.hooksRegistry!,
    hookRegistry: (env.ENS_HOOK_REGISTRY as Address) ?? json.hookRegistry!,
    hookwatch: (env.HOOKWATCH_ADDRESS as Address) ?? json.hookwatch!,
    owner: getAddress(json.owner!),
    resolver: json.resolver,
    statusResolver: json.statusResolver,
  }
}

/** Refuse mainnet and every chain that is not Sepolia. */
export function assertResolverChain(chainId: number): void {
  if (chainId === 1) throw new Error('refusing chainId 1 (Ethereum mainnet): this resolver targets Sepolia only')
  if (chainId !== ENS_SEPOLIA.chainId) {
    throw new Error(`expected Sepolia (11155111), got ${chainId}`)
  }
}

/** True when on-chain runtime code equals the built artifact, immutables masked. */
export function matchesBuiltResolver(onchain: Hex): boolean {
  const artifact = JSON.parse(readFileSync(buildResolverArtifact(), 'utf8')) as {
    deployedBytecode: { object: Hex; immutableReferences?: Record<string, { start: number; length: number }[]> }
  }
  // Drop the trailing CBOR metadata (its length is the last 2 bytes), so a comment edit or
  // a rebuild with different metadata does not count as a different resolver.
  const stripMetadata = (code: Buffer) => {
    if (code.length < 2) return code
    const metaLength = code.readUInt16BE(code.length - 2) + 2
    return metaLength < code.length ? code.subarray(0, code.length - metaLength) : code
  }
  const built = Buffer.from(stripMetadata(Buffer.from(artifact.deployedBytecode.object.slice(2), 'hex')))
  const live = Buffer.from(stripMetadata(Buffer.from(onchain.slice(2), 'hex')))
  if (built.length !== live.length) return false
  for (const refs of Object.values(artifact.deployedBytecode.immutableReferences ?? {})) {
    for (const { start, length } of refs) {
      built.fill(0, start, start + length)
      live.fill(0, start, start + length)
    }
  }
  return built.equals(live)
}

/** Throw unless every ENS answer equals what Hook Radar says on chain right now. */
export async function assertNamesMatchChain(
  client: EnsClient,
  hookwatch: Address,
  results: VerifyResult[],
  hooks: Address[],
): Promise<void> {
  for (let i = 0; i < results.length; i++) {
    const hook = hooks[i]!
    const r = results[i]!
    const [rec, flagged] = await Promise.all([
      client.readContract({ address: hookwatch, abi: hookWatchAbi, functionName: 'record', args: [hook] }),
      client.readContract({ address: hookwatch, abi: hookWatchAbi, functionName: 'isFlagged', args: [hook] }),
    ])
    const expected = flagged ? 'flagged' : rec.cleanTrades > 0n ? 'clean' : 'unknown'
    const problems: string[] = []
    if (r.status !== expected) problems.push(`status ${r.status} != ${expected}`)
    if (r.clean !== rec.cleanTrades.toString()) problems.push(`clean ${r.clean} != ${rec.cleanTrades}`)
    if (r.shortfalls !== rec.shortfalls.toString()) problems.push(`shortfalls ${r.shortfalls} != ${rec.shortfalls}`)
    if (r.worstGapBps !== rec.worstGapBps.toString()) problems.push(`worstGapBps ${r.worstGapBps} != ${rec.worstGapBps}`)
    if (!r.address || getAddress(r.address) !== getAddress(hook)) problems.push(`addr ${r.address} != ${hook}`)
    if (problems.length > 0) throw new Error(`${r.name} does not match Hook Radar: ${problems.join('; ')}`)
  }
}

export async function deployStatusResolver(ctx: TxContext, hookwatch: Address): Promise<Address> {
  const artifact = JSON.parse(readFileSync(buildResolverArtifact(), 'utf8')) as {
    abi: unknown
    bytecode: { object: Hex }
  }
  if (!artifact.bytecode?.object || artifact.bytecode.object === '0x') {
    throw new Error(`no bytecode in ${ARTIFACT}; run forge build`)
  }
  const hash = await ctx.wallet.client.deployContract({
    abi: artifact.abi as never,
    bytecode: artifact.bytecode.object,
    args: [hookwatch],
  })
  const receipt = await ctx.client.waitForTransactionReceipt({ hash })
  if (!receipt.contractAddress) throw new Error('HookStatusResolver deploy failed')
  ctx.onTx?.(hash, `deploy HookStatusResolver ${receipt.contractAddress}`)
  return receipt.contractAddress
}

/**
 * Reuse a recorded HookStatusResolver that still points at this Hook Radar, or
 * deploy a fresh one. Live re-runs therefore cost no deploy transaction.
 */
export async function ensureStatusResolver(
  ctx: TxContext,
  hookwatch: Address,
  existing?: Address,
  forceDeploy = false,
): Promise<{ resolver: Address; deployed: boolean }> {
  if (!forceDeploy && existing) {
    const code = await ctx.client.getCode({ address: existing })
    if (code && code !== '0x') {
      const wired = await ctx.client.readContract({
        address: existing,
        abi: hookStatusResolverAbi,
        functionName: 'hookWatch',
      })
      // Reuse only the same build: a resolver deployed from older source (say, before
      // multicall support) must be replaced, not silently kept.
      if (wired.toLowerCase() === hookwatch.toLowerCase() && matchesBuiltResolver(code)) {
        return { resolver: existing, deployed: false }
      }
    }
  }
  return { resolver: await deployStatusResolver(ctx, hookwatch), deployed: true }
}

async function setResolverIfChanged(
  ctx: TxContext,
  registry: Address,
  anyId: bigint,
  resolver: Address,
  label: string,
): Promise<{ changed: boolean; resolver: Address }> {
  const before = await ctx.client.readContract({
    address: registry,
    abi: permissionedRegistryAbi,
    functionName: 'getResolver',
    args: [label],
  })
  if (before.toLowerCase() === resolver.toLowerCase()) return { changed: false, resolver: before }
  await setResolver(ctx, registry, anyId, resolver)
  return { changed: true, resolver }
}

/**
 * Point the `hooks` label (wildcard for unregistered hooks) and every registered
 * hook label at `resolver`. Idempotent: unchanged entries cost no transaction.
 */
export async function pointHooksAtResolver(
  ctx: TxContext,
  opts: {
    hooksRegistry: Address
    hookRegistry: Address
    hookwatch: Address
    resolver: Address
    hooksNamespace?: string
  },
): Promise<PointResult> {
  const namespace = (opts.hooksNamespace ?? HOOKS_NAMESPACE).toLowerCase()
  const hooksLabel = namespace.split('.')[0]!

  const hooksTokenId = await ctx.client.readContract({
    address: opts.hooksRegistry,
    abi: permissionedRegistryAbi,
    functionName: 'findTokenId',
    args: [hooksLabel],
  })
  const hooksStatus = await ctx.client.readContract({
    address: opts.hooksRegistry,
    abi: permissionedRegistryAbi,
    functionName: 'getStatus',
    args: [hooksTokenId],
  })
  if (hooksStatus === 0) throw new Error(`${hooksLabel} is not registered in ${opts.hooksRegistry}`)

  const hooksResult = await setResolverIfChanged(
    ctx,
    opts.hooksRegistry,
    hooksTokenId,
    opts.resolver,
    hooksLabel,
  )
  let changed = hooksResult.changed ? 1 : 0

  const hooks = (await ctx.client.readContract({
    address: opts.hookwatch,
    abi: hookWatchAbi,
    functionName: 'hooksSeen',
  })) as Address[]

  const hookNames: PointResult['hookNames'] = []
  for (const hook of hooks) {
    const label = hookLabel(hook)
    const tokenId = await ctx.client.readContract({
      address: opts.hookRegistry,
      abi: permissionedRegistryAbi,
      functionName: 'findTokenId',
      args: [label],
    })
    const status = await ctx.client.readContract({
      address: opts.hookRegistry,
      abi: permissionedRegistryAbi,
      functionName: 'getStatus',
      args: [tokenId],
    })
    if (status === 0) continue // never registered: the parent wildcard already answers
    const result = await setResolverIfChanged(ctx, opts.hookRegistry, tokenId, opts.resolver, label)
    if (result.changed) changed++
    hookNames.push({ hook, name: hookName(hook, namespace), tokenId, resolver: result.resolver })
  }

  return {
    hooksLabel,
    hooksTokenId,
    hooksResolver: hooksResult.resolver,
    hookNames,
    changed,
  }
}

export interface VerifyResult {
  name: string
  status: string | null
  clean: string | null
  shortfalls: string | null
  worstGapBps: string | null
  lastProof: string | null
  address: Address | null
}

/** Read one hook name through the Universal Resolver. */
export async function verifyHookName(
  client: EnsClient,
  hook: Address,
  namespace = HOOKS_NAMESPACE,
  universalResolver: Address = ENS_SEPOLIA.universalResolver,
): Promise<VerifyResult> {
  const name = hookName(hook, namespace)
  const [status, clean, shortfalls, worstGapBps, lastProof, address] = await Promise.all([
    getEnsText(client as never, { name, key: RECORD_KEYS.status, universalResolverAddress: universalResolver }),
    getEnsText(client as never, { name, key: RECORD_KEYS.clean, universalResolverAddress: universalResolver }),
    getEnsText(client as never, { name, key: RECORD_KEYS.shortfalls, universalResolverAddress: universalResolver }),
    getEnsText(client as never, { name, key: RECORD_KEYS.worstGapBps, universalResolverAddress: universalResolver }),
    getEnsText(client as never, { name, key: RECORD_KEYS.lastProof, universalResolverAddress: universalResolver }),
    getEnsAddress(client as never, { name, universalResolverAddress: universalResolver }),
  ])
  return { name, status, clean, shortfalls, worstGapBps, lastProof, address }
}

/** A deterministic address that really has no hook subname in the hook registry. */
export async function findUnregisteredHook(
  client: EnsClient,
  hookRegistry: Address,
): Promise<Address> {
  for (let i = 0xd0; i <= 0xfe; i++) {
    const hook = `0x${i.toString(16).padStart(2, '0').repeat(20)}` as Address
    const tokenId = await client.readContract({
      address: hookRegistry,
      abi: permissionedRegistryAbi,
      functionName: 'findTokenId',
      args: [hookLabel(hook)],
    })
    const status = await client.readContract({
      address: hookRegistry,
      abi: permissionedRegistryAbi,
      functionName: 'getStatus',
      args: [tokenId],
    })
    if (status === 0) return hook
  }
  throw new Error('could not find an unregistered hook label')
}

export interface ForkOptions {
  rpcUrl?: string
  deployment?: ResolverDeployment
  deploymentFile?: string
  onTx?: TxReporter
  log?: (message: string) => void
  /** Run one guarded swap and show the ENS answer change with no keeper. */
  mutate?: boolean
  universalResolver?: Address
  /** Deploy a new resolver even when the deployment record already names a working one. */
  forceDeploy?: boolean
}

function isLocalRpc(rpcUrl: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(rpcUrl)
}

/** Fork/test path: impersonate the live owner and use anvil helpers only. */
export async function runForkResolver(opts: ForkOptions = {}): Promise<{
  resolver: Address
  pointed: PointResult
  unregistered: VerifyResult
  hooks: VerifyResult[]
  mutation?: { hook: Address; before: VerifyResult; after: VerifyResult }
}> {
  const rpcUrl = opts.rpcUrl ?? process.env.RPC_URL ?? 'http://127.0.0.1:8551'
  if (!isLocalRpc(rpcUrl)) {
    throw new Error('--fork is anvil only: refusing a non-local RPC')
  }
  const log = opts.log ?? ((message: string) => console.log(message))
  const client = createEnsPublicClient(rpcUrl)
  const chainId = await client.getChainId()
  assertResolverChain(chainId)

  const deployment = opts.deployment ?? loadResolverDeployment(opts.deploymentFile ?? LIVE_DEPLOYMENTS_FILE)
  const namespace = `hooks.${deployment.rootName}`

  await rpc(client, 'anvil_impersonateAccount', [deployment.owner])
  await rpc(client, 'anvil_setBalance', [deployment.owner, toHex(parseEther('100'))])

  // A JSON-RPC account: anvil signs eth_sendTransaction for the impersonated owner.
  const impersonated = createWalletClient({
    account: deployment.owner,
    chain: ensChain(rpcUrl) as Chain,
    transport: http(rpcUrl),
  })
  const wallet = { client: impersonated, account: { address: deployment.owner } } as unknown as EnsWallet
  const ctx: TxContext = { client, wallet, anvil: true, onTx: opts.onTx }

  const { resolver, deployed } = await ensureStatusResolver(
    ctx,
    deployment.hookwatch,
    deployment.statusResolver,
    opts.forceDeploy,
  )
  log(`[fork] HookStatusResolver ${resolver}${deployed ? ' (deployed)' : ' (reused)'}`)

  const pointed = await pointHooksAtResolver(ctx, {
    hooksRegistry: deployment.hooksRegistry,
    hookRegistry: deployment.hookRegistry,
    hookwatch: deployment.hookwatch,
    resolver,
    hooksNamespace: namespace,
  })
  log(
    `[fork] ${pointed.hooksLabel} -> ${pointed.hooksResolver}; ${pointed.hookNames.length} registered hook names, ${pointed.changed} resolver writes`,
  )

  const unregisteredHook = await findUnregisteredHook(client, deployment.hookRegistry)
  const unregistered = await verifyHookName(client, unregisteredHook, namespace, opts.universalResolver)
  log(`[fork] unregistered ${unregistered.name} -> status=${JSON.stringify(unregistered.status)} addr=${unregistered.address}`)

  const hooks: VerifyResult[] = []
  for (const entry of pointed.hookNames) {
    const result = await verifyHookName(client, entry.hook, namespace, opts.universalResolver)
    hooks.push(result)
    log(
      `[fork] registered ${result.name} -> status=${JSON.stringify(result.status)} clean=${result.clean} shortfalls=${result.shortfalls} lastProof=${JSON.stringify(result.lastProof)}`,
    )
  }

  let mutation: { hook: Address; before: VerifyResult; after: VerifyResult } | undefined
  if (opts.mutate) {
    // Prefer a flagged hook: its shortfall count and last-proof id both move.
    let target = pointed.hookNames[0]?.hook
    for (const entry of pointed.hookNames) {
      const flagged = await client.readContract({
        address: deployment.hookwatch,
        abi: hookWatchAbi,
        functionName: 'isFlagged',
        args: [entry.hook],
      })
      if (flagged) {
        target = entry.hook
        break
      }
    }
    if (!target) throw new Error('no registered hook to mutate')
    const before = await verifyHookName(client, target, namespace, opts.universalResolver)
    await guardedSwapThroughFork(ctx, target)
    const after = await verifyHookName(client, target, namespace, opts.universalResolver)
    mutation = { hook: target, before, after }
    log(
      `[fork] after a guarded swap (no keeper): ${after.name} clean=${before.clean}->${after.clean} shortfalls=${before.shortfalls}->${after.shortfalls} lastProof=${JSON.stringify(before.lastProof)}->${JSON.stringify(after.lastProof)}`,
    )
    if (before.clean === after.clean && before.shortfalls === after.shortfalls) {
      throw new Error('the ENS answer did not change after the guarded swap')
    }
  }

  // Re-read after any mutation so the check compares against current chain state.
  const finalHooks: VerifyResult[] = []
  for (const entry of pointed.hookNames) {
    finalHooks.push(await verifyHookName(client, entry.hook, namespace, opts.universalResolver))
  }
  await assertNamesMatchChain(
    client,
    deployment.hookwatch,
    [unregistered, ...finalHooks],
    [unregisteredHook, ...pointed.hookNames.map((e) => e.hook)],
  )
  log('[fork] every name matches Hook Radar on chain')

  return { resolver, pointed, unregistered, hooks, mutation }
}

interface RepoDeployment {
  hookWatch: Address
  pools: Record<
    string,
    {
      currency0: Address
      currency1: Address
      fee: number
      tickSpacing: number
      hooks: Address
    }
  >
}

/**
 * One Report-mode guarded swap through the planted quote-dodging pool, from the
 * impersonated deployer. Adds one shortfall (and one proof) to that hook.
 */
async function guardedSwapThroughFork(ctx: TxContext, hook: Address): Promise<Hex> {
  const repo = JSON.parse(readFileSync(REPO_DEPLOYMENT_FILE, 'utf8')) as RepoDeployment
  const pool =
    Object.values(repo.pools).find((p) => p.hooks.toLowerCase() === hook.toLowerCase())
    ?? Object.values(repo.pools).find((p) => p.hooks !== '0x0000000000000000000000000000000000000000')
  if (!pool) throw new Error(`no pool for hook ${hook} in ${REPO_DEPLOYMENT_FILE}`)

  const amountIn = 1_000_000_000_000_000n // 1e15, same size the e2e uses
  const hash = await ctx.wallet.client.writeContract({
    address: repo.hookWatch,
    abi: hookWatchAbi,
    functionName: 'guardedSwap',
    args: [
      {
        currency0: pool.currency0,
        currency1: pool.currency1,
        fee: pool.fee,
        tickSpacing: pool.tickSpacing,
        hooks: pool.hooks,
      },
      true,
      amountIn,
      0n,
      0, // IHookWatch.Mode.Report
      '0x',
    ],
    gas: 2_000_000n,
  })
  const receipt = await ctx.client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error('guardedSwap reverted on the fork')
  ctx.onTx?.(hash, 'guardedSwap (fork mutation)')
  return hash
}

/** Live path: the only place a real key is read. Refuses anything but Sepolia. */
export async function runLiveResolver(opts: {
  rpcUrl?: string
  keyFile?: string
  deploymentFile?: string
  onTx?: TxReporter
  log?: (message: string) => void
  writeDeployment?: boolean
  forceDeploy?: boolean
} = {}): Promise<{ resolver: Address; pointed: PointResult; unregistered: VerifyResult; hooks: VerifyResult[] }> {
  const rpcUrl = opts.rpcUrl ?? process.env.RPC_URL
  if (!rpcUrl) throw new Error('RPC_URL is required in live mode (no localhost fallback)')
  const keyFile = opts.keyFile ?? process.env.HOOKWATCH_KEY_FILE
  if (!keyFile) throw new Error('HOOKWATCH_KEY_FILE is required in live mode')
  const privateKey = readPrivateKeyFile(keyFile)

  const log = opts.log ?? ((message: string) => console.log(message))
  const client = createEnsPublicClient(rpcUrl)
  assertResolverChain(await client.getChainId())

  const deploymentFile = opts.deploymentFile ?? LIVE_DEPLOYMENTS_FILE
  const deployment = loadResolverDeployment(deploymentFile, { envOverrides: false })
  for (const key of ['HOOKWATCH_ADDRESS', 'ENS_HOOKS_REGISTRY', 'ENS_HOOK_REGISTRY', 'HOOKWATCH_ROOT']) {
    if (process.env[key]) log(`[live] ignoring ${key} from the environment; live mode uses ${deploymentFile}`)
  }
  const namespace = `hooks.${deployment.rootName}`
  const wallet = createEnsWalletClient(privateKey, rpcUrl)
  const ctx: TxContext = { client, wallet, onTx: opts.onTx }

  const { resolver, deployed } = await ensureStatusResolver(
    ctx,
    deployment.hookwatch,
    deployment.statusResolver,
    opts.forceDeploy,
  )
  log(`[live] HookStatusResolver ${resolver}${deployed ? ' (deployed)' : ' (reused)'}`)
  const pointed = await pointHooksAtResolver(ctx, {
    hooksRegistry: deployment.hooksRegistry,
    hookRegistry: deployment.hookRegistry,
    hookwatch: deployment.hookwatch,
    resolver,
    hooksNamespace: namespace,
  })
  log(`[live] ${pointed.changed} resolver entries updated`)

  const unregisteredHook = await findUnregisteredHook(client, deployment.hookRegistry)
  const unregistered = await verifyHookName(client, unregisteredHook, namespace)
  const hooks: VerifyResult[] = []
  for (const entry of pointed.hookNames) {
    hooks.push(await verifyHookName(client, entry.hook, namespace))
  }

  await assertNamesMatchChain(
    client,
    deployment.hookwatch,
    [unregistered, ...hooks],
    [unregisteredHook, ...pointed.hookNames.map((e) => e.hook)],
  )
  log(`[live] every name matches Hook Radar on chain`)

  if (opts.writeDeployment !== false) {
    const path = resolve(process.cwd(), deploymentFile)
    const json = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    json.statusResolver = resolver
    writeFileSync(path, `${JSON.stringify(json, null, 2)}\n`)
    log(`[live] wrote statusResolver ${resolver} to ${path}`)
  }

  return { resolver, pointed, unregistered, hooks }
}

function parseArgs(argv: string[]) {
  const value = (name: string) => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : undefined
  }
  return {
    fork: argv.includes('--fork'),
    mutate: argv.includes('--mutate'),
    forceDeploy: argv.includes('--force-deploy'),
    rpcUrl: value('--rpc'),
    deploymentFile: value('--deployment'),
    keyFile: value('--key-file'),
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.fork) {
    const result = await runForkResolver({
      rpcUrl: args.rpcUrl ?? process.env.RPC_URL,
      deploymentFile: args.deploymentFile,
      mutate: args.mutate,
      forceDeploy: args.forceDeploy,
      onTx: (hash, label) => console.log(`[fork] tx ${label}: ${hash}`),
    })
    console.log(JSON.stringify(result, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2))
    return
  }

  const result = await runLiveResolver({
    rpcUrl: args.rpcUrl ?? process.env.RPC_URL,
    keyFile: args.keyFile ?? process.env.HOOKWATCH_KEY_FILE,
    deploymentFile: args.deploymentFile,
    forceDeploy: args.forceDeploy,
    onTx: (hash, label) =>
      console.log(`[live] tx ${label}: https://sepolia.etherscan.io/tx/${hash}`),
  })
  console.log(JSON.stringify(result, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2))
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('[liveResolver] FAILED')
    console.error(err)
    process.exit(1)
  })
}
