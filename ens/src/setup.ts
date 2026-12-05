/**
 * End-to-end setup, shared by the local fork (`setupLocal`) and live mode
 * (`src/live.ts` → `provision({ live: true })`).
 *
 *   anvil --fork-url https://sepolia.gateway.tenderly.co --port 8548
 *   cd ens && bun src/setup.ts
 *
 * It registers hookwatch.eth with a fresh ENSv2 PermissionedResolver, builds the
 * hooks.hookwatch.eth subregistry tree, registers the canary/trader agent seats,
 * grants the keeper only ROLE_SET_TEXT (+ ROLE_REGISTRAR on the hooks registry),
 * and runs the keeper once.
 *
 * `live: true` forbids every anvil_* / evm_* call: no funding, no delegation
 * clearing, no clock jump. The .eth commit/reveal really waits
 * MIN_COMMITMENT_AGE (with a countdown). The flow is idempotent: an existing
 * hookwatch.eth owned by the same wallet, existing registry proxies, existing
 * seats and unchanged records cost no transactions.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { formatEther, parseEther, type Address } from 'viem'
import {
  DEPLOYMENTS_FILE,
  ENS_SEPOLIA,
  HOOKS_NAMESPACE,
  KEEPER_PRIVATE_KEY,
  LIVE_DEPLOYMENTS_FILE,
  OWNER_PRIVATE_KEY,
  ROOT_NAME,
  REGISTRY_ROLE,
  RESOLVER_ROLE,
  RPC_URL,
  YEAR,
} from './config'
import {
  ethRegistrarAbi,
  mockHookWatchAbi,
  permissionedRegistryAbi,
  permissionedResolverAbi,
} from './abis'
import { createEnsPublicClient, createEnsWalletClient, expectContract } from './client'
import {
  clearDelegation,
  deployResolver,
  deployUserRegistry,
  fund,
  mintTestUsdc,
  registerEthName,
  registerLabel,
  setRecordsIfChanged,
  setSubregistry,
  type TxContext,
  type TxReporter,
} from './ensv2'
import { ensureSeats, rootRecords, type SeatResult } from './seats'
import { loadKeeperConfig, syncAll, type EnsDeployment, type KeeperConfig } from './keeper'
import { rootAgentContext } from './records'

const LANE_ROOT = resolve(import.meta.dir, '..')
const MOCK_ARTIFACT = resolve(LANE_ROOT, 'out/MockHookWatch.sol/MockHookWatch.json')
/** Machine-readable deployment the `deploy` lane writes at the repo root. */
export const REPO_DEPLOYMENT_FILE = resolve(LANE_ROOT, '../deployments/11155111.json')

export const SEED_HOOKS = {
  honest: '0x00000000000000000000000000000000000000aa' as Address,
  malicious: '0x00000000000000000000000000000000000000bb' as Address,
  fresh: '0x00000000000000000000000000000000000000cc' as Address,
}

function forgeBinary(): string {
  if (process.env.FORGE_BIN) return process.env.FORGE_BIN
  const foundry = `${homedir()}/.foundry/bin/forge`
  return existsSync(foundry) ? foundry : 'forge'
}

/** Compile ens/contracts (MockHookWatch) with the lane-local foundry.toml. */
export function buildMockArtifact(): string {
  // Rebuild when a source file is newer than the artifact, so editing the mock
  // (e.g. adding the ShortfallRecorded event) is not masked by a stale out/.
  const stale =
    !existsSync(MOCK_ARTIFACT) ||
    process.env.FORCE_BUILD === '1' ||
    statSync(resolve(LANE_ROOT, 'contracts/src/MockHookWatch.sol')).mtimeMs > statSync(MOCK_ARTIFACT).mtimeMs
  if (stale) {
    execFileSync(forgeBinary(), ['build'], { cwd: LANE_ROOT, stdio: 'pipe' })
  }
  return MOCK_ARTIFACT
}

export async function deployMockHookWatch(ctx: TxContext): Promise<Address> {
  const artifact = JSON.parse(readFileSync(buildMockArtifact(), 'utf8')) as {
    abi: unknown
    bytecode: { object: `0x${string}` }
  }
  const hash = await ctx.wallet.client.deployContract({
    abi: artifact.abi as never,
    bytecode: artifact.bytecode.object,
  })
  const receipt = await ctx.client.waitForTransactionReceipt({ hash })
  if (!receipt.contractAddress) throw new Error('MockHookWatch deploy failed')
  return receipt.contractAddress
}

/** Kept for callers that used to import it from here. */
export { rootAgentContext }

export interface SetupOptions {
  rpcUrl?: string
  /** Write a deployment file (default true). */
  writeDeployment?: boolean
  /** Override the deployment file path (live mode defaults to deployments.live.json). */
  writeDeploymentPath?: string
  /** Seed MockHookWatch and run the keeper (default true). */
  seed?: boolean
  /**
   * Which router to mirror: an address (the real Hook Radar router) or `'mock'` (deploy
   * and seed MockHookWatch). Default: HOOKWATCH_ADDRESS, then the repo
   * deployment file, then the mock.
   */
  hookwatch?: Address | 'mock'
  /** Deployment JSON to read `hookWatch` from; `null` disables the file lookup. */
  deploymentFile?: string | null
  /** Root owner key (default OWNER_PRIVATE_KEY). */
  ownerKey?: `0x${string}`
  /** Keeper key (default KEEPER_PRIVATE_KEY; live mode defaults to ownerKey). */
  keeperKey?: `0x${string}`
  /** Real network: no anvil_* / evm_* calls, really wait MIN_COMMITMENT_AGE. */
  live?: boolean
  /** Fork test only: permit anvil_* / evm_* helpers (HOOKWATCH_ALLOW_ANVIL). */
  allowAnvil?: boolean
  /** Register the canary/trader agent seats. */
  seats?: boolean
  /** Agent ids from an earlier run (an ENS `agent-id` record takes priority). */
  knownAgentIds?: Partial<Record<string, bigint>>
  /** Every transaction this run sends. */
  onTx?: TxReporter
  log?: (message: string) => void
}

export interface ResolvedRouter {
  /** Address of the real Hook Radar router, when one was resolved. */
  address?: Address
  /** True when setup should deploy and seed MockHookWatch. */
  mock: boolean
  source: 'option' | 'env' | 'deployment' | 'mock'
}

/** Read the real Hook Radar address the deploy lane recorded, if any. */
export function hookWatchFromDeployment(file = REPO_DEPLOYMENT_FILE): Address | undefined {
  if (!existsSync(file)) return undefined
  try {
    const json = JSON.parse(readFileSync(file, 'utf8')) as { hookWatch?: unknown }
    const address = json.hookWatch
    return typeof address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(address) ? (address as Address) : undefined
  } catch {
    // A malformed deployment record means "no deployment", not a crash.
    return undefined
  }
}

/** Decide whether to mirror the real router or the test mock. */
export function resolveHookWatch(opts: Pick<SetupOptions, 'hookwatch' | 'deploymentFile'> = {}): ResolvedRouter {
  if (opts.hookwatch === 'mock') return { mock: true, source: 'mock' }
  if (opts.hookwatch) return { address: opts.hookwatch, mock: false, source: 'option' }

  const env = process.env.HOOKWATCH_ADDRESS
  if (env && /^0x[0-9a-fA-F]{40}$/.test(env)) return { address: env as Address, mock: false, source: 'env' }

  const fromFile =
    opts.deploymentFile === null ? undefined : hookWatchFromDeployment(opts.deploymentFile ?? REPO_DEPLOYMENT_FILE)
  if (fromFile) return { address: fromFile, mock: false, source: 'deployment' }

  return { mock: true, source: 'mock' }
}

export interface LocalSetup extends EnsDeployment {
  hooksNamespace: string
  ownerPrivateKey: `0x${string}`
  keeperPrivateKey: `0x${string}`
  live: boolean
  seats: SeatResult[]
}

async function state(client: TxContext['client'], registry: Address, anyId: bigint) {
  const s = await client.readContract({
    address: registry,
    abi: permissionedRegistryAbi,
    functionName: 'getState',
    args: [anyId],
  })
  return { status: s.status, expiry: s.expiry, latestOwner: s.latestOwner, tokenId: s.tokenId, resource: s.resource }
}

/**
 * The one setup + keeper flow. `live: false` is the anvil-fork path used by
 * setupLocal and the tests; `live: true` is the real-network path.
 */
export async function provision(opts: SetupOptions = {}): Promise<LocalSetup> {
  const live = opts.live === true
  const allowAnvil = opts.allowAnvil ?? !live
  const onTx = opts.onTx
  const log = opts.log ?? ((message: string) => console.log(message))
  const rpcUrl = opts.rpcUrl ?? RPC_URL
  const client = createEnsPublicClient(rpcUrl)
  const chainId = await client.getChainId()
  if (chainId === 1) throw new Error('refusing chainId 1 (Ethereum mainnet): this lane is Sepolia only')
  if (chainId !== ENS_SEPOLIA.chainId) {
    throw new Error(`expected Sepolia (11155111) on ${rpcUrl}, got ${chainId}`)
  }

  const ownerKey = opts.ownerKey ?? OWNER_PRIVATE_KEY
  const keeperKey = opts.keeperKey ?? (live ? ownerKey : KEEPER_PRIVATE_KEY)
  const owner = createEnsWalletClient(ownerKey, rpcUrl)
  const keeper = createEnsWalletClient(keeperKey, rpcUrl)
  const ctx: TxContext = { client, wallet: owner, anvil: allowAnvil, onTx }

  if (allowAnvil) {
    const balance = await client.getBalance({ address: owner.account.address })
    if (balance < parseEther('1')) await fund(client, owner.account.address, '1000')
    if ((await client.getBalance({ address: keeper.account.address })) < parseEther('1')) {
      await fund(client, keeper.account.address, '1000')
    }
    // Sepolia test EOAs may carry EIP-7702 delegation code; ERC1155 minting then
    // treats them as contracts. Strip it on the fork.
    await clearDelegation(client, owner.account.address)
    await clearDelegation(client, keeper.account.address)
  } else {
    const ownerCode = await client.getCode({ address: owner.account.address })
    if (ownerCode && ownerCode !== '0x') {
      if (ownerCode.startsWith('0xef0100')) {
        throw new Error(
          `wallet ${owner.account.address} has an EIP-7702 delegation; ENSv2 ERC1155 registration will treat it as a contract. Use a plain EOA key.`,
        )
      }
      log(`[setup] warning: wallet ${owner.account.address} has code; ERC1155/721 receivers may reject it`)
    }
  }
  log(`[setup] owner ${owner.account.address} (${formatEther(await client.getBalance({ address: owner.account.address }))} ETH)`)

  const [rootLabel, ...rest] = ROOT_NAME.split('.')
  if (!rootLabel || rest.join('.') !== 'eth') throw new Error(`HOOKWATCH_ROOT must be a 2LD .eth name, got ${ROOT_NAME}`)

  // Router to mirror: the real Hook Radar router from HOOKWATCH_ADDRESS or the repo
  // deployment record; MockHookWatch only for the fork path.
  const router = resolveHookWatch(opts)
  let hookwatch: Address
  if (!router.mock && router.address) {
    await expectContract(client, router.address, `Hook Radar (${router.source})`)
    hookwatch = router.address
    log(`[setup] using Hook Radar ${hookwatch} (${router.source}); no mock seed data`)
  } else {
    if (live) {
      throw new Error(
        'no Hook Radar deployment found: set HOOKWATCH_ADDRESS or add hookWatch to deployments/11155111.json (live mode never deploys the mock)',
      )
    }
    hookwatch = await deployMockHookWatch(ctx)
    log(`[setup] MockHookWatch ${hookwatch} (no Hook Radar deployment found; tests only)`)
  }

  // 1. Per-account PermissionedResolver (deterministic, reused on a re-run).
  let resolver = await deployResolver(ctx, owner.account.address)

  // 2. hookwatch.eth through the ENSv2 ETHRegistrar (commit / reveal).
  const available = await client.readContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'isAvailable',
    args: [rootLabel],
  })
  let rootTokenId: bigint
  if (available) {
    // Mint the test USDC only when a registration is about to happen; a re-run
    // reuses the name and must not top the balance back up (extra tx).
    await mintTestUsdc(ctx, owner.account.address)
    rootTokenId = await registerEthName(ctx, {
      label: rootLabel,
      owner: owner.account.address,
      resolver,
      duration: YEAR,
    })
    log(`[setup] registered ${ROOT_NAME}`)
  } else {
    const existingOwner = await client.readContract({
      address: ENS_SEPOLIA.ethRegistry,
      abi: permissionedRegistryAbi,
      functionName: 'findOwner',
      args: [rootLabel],
    })
    if (existingOwner.toLowerCase() !== owner.account.address.toLowerCase()) {
      throw new Error(
        `${ROOT_NAME} is already owned by ${existingOwner}; set HOOKWATCH_ROOT or use the owning wallet`,
      )
    }
    rootTokenId = await client.readContract({
      address: ENS_SEPOLIA.ethRegistry,
      abi: permissionedRegistryAbi,
      functionName: 'findTokenId',
      args: [rootLabel],
    })
    resolver = await client.readContract({
      address: ENS_SEPOLIA.ethRegistry,
      abi: permissionedRegistryAbi,
      functionName: 'getResolver',
      args: [rootLabel],
    })
    log(`[setup] ${ROOT_NAME} already registered by this wallet; reusing resolver ${resolver}`)
  }

  const rootState = await state(client, ENS_SEPOLIA.ethRegistry, rootTokenId)
  const expiry = rootState.expiry > BigInt(Math.floor(Date.now() / 1000)) + 2n * YEAR
    ? rootState.expiry
    : BigInt(Math.floor(Date.now() / 1000)) + 5n * YEAR

  // 3. hooks.hookwatch.eth subtree:
  //    ETHRegistry(hookwatch.eth) --subregistry--> hooksRegistry(U)
  //    U("hooks") --subregistry--> hookRegistry(H) --one reserved label per hook--> resolver
  const hooksRegistry = await deployUserRegistry(ctx, owner.account.address, ROOT_NAME)
  log(`[setup] hooks registry ${hooksRegistry}`)

  const currentSubregistry = await client.readContract({
    address: ENS_SEPOLIA.ethRegistry,
    abi: permissionedRegistryAbi,
    functionName: 'getSubregistry',
    args: [rootLabel],
  })
  if (currentSubregistry === '0x0000000000000000000000000000000000000000') {
    await setSubregistry(ctx, ENS_SEPOLIA.ethRegistry, rootTokenId, hooksRegistry)
    log(`[setup] attached ${hooksRegistry} as subregistry of ${ROOT_NAME}`)
  } else if (currentSubregistry.toLowerCase() !== hooksRegistry.toLowerCase()) {
    throw new Error(`subregistry of ${ROOT_NAME} is already ${currentSubregistry}; set HOOKWATCH_ROOT`)
  }

  const hookRegistry = await deployUserRegistry(ctx, owner.account.address, HOOKS_NAMESPACE)
  log(`[setup] hook registry ${hookRegistry}`)
  const hooksLabel = HOOKS_NAMESPACE.split('.')[0]!
  const hooksTokenId = await client.readContract({
    address: hooksRegistry,
    abi: permissionedRegistryAbi,
    functionName: 'findTokenId',
    args: [hooksLabel],
  })
  const hooksStatus = await client.readContract({
    address: hooksRegistry,
    abi: permissionedRegistryAbi,
    functionName: 'getStatus',
    args: [hooksTokenId],
  })
  if (hooksStatus === 0) {
    await registerLabel(ctx, hooksRegistry, hooksLabel, {
      subregistry: hookRegistry,
      resolver,
      expiry,
    })
    log(`[setup] reserved ${HOOKS_NAMESPACE} in ${hooksRegistry}`)
  }

  // 4. Root records: router + chain + how any agent looks up a hook. Unchanged
  //    records cost no transaction, so a live re-run writes nothing here.
  const rootHash = await setRecordsIfChanged(
    ctx,
    resolver,
    ROOT_NAME,
    rootRecords({ rootName: ROOT_NAME, hooksNamespace: HOOKS_NAMESPACE, hookwatch }),
  )
  log(`[setup] root records ${rootHash ? `updated ${rootHash}` : 'unchanged'}`)

  // 5. Keeper only gets ROLE_SET_TEXT (+ ROLE_REGISTRAR to add new hook labels).
  const grantResolverRole = await client.readContract({
    address: resolver,
    abi: permissionedResolverAbi,
    functionName: 'hasRootRoles',
    args: [RESOLVER_ROLE.SET_TEXT, keeper.account.address],
  })
  if (!grantResolverRole) {
    const hash = await owner.client.writeContract({
      address: resolver,
      abi: permissionedResolverAbi,
      functionName: 'grantRootRoles',
      args: [RESOLVER_ROLE.SET_TEXT, keeper.account.address],
    })
    await client.waitForTransactionReceipt({ hash })
    onTx?.(hash, `grant ROLE_SET_TEXT to keeper`)
  }
  const grantRegistrar = await client.readContract({
    address: hookRegistry,
    abi: permissionedRegistryAbi,
    functionName: 'hasRootRoles',
    args: [REGISTRY_ROLE.REGISTRAR, keeper.account.address],
  })
  if (!grantRegistrar) {
    const hash = await owner.client.writeContract({
      address: hookRegistry,
      abi: permissionedRegistryAbi,
      functionName: 'grantRootRoles',
      args: [REGISTRY_ROLE.REGISTRAR, keeper.account.address],
    })
    await client.waitForTransactionReceipt({ hash })
    onTx?.(hash, `grant ROLE_REGISTRAR to keeper`)
  }
  log(`[setup] keeper ${keeper.account.address} has ROLE_SET_TEXT + ROLE_REGISTRAR`)

  // 6. Agent seats directly under the root (canary + trader).
  let seats: SeatResult[] = []
  if (opts.seats) {
    seats = await ensureSeats({
      ctx,
      registry: hooksRegistry,
      resolver,
      rootName: ROOT_NAME,
      hooksNamespace: HOOKS_NAMESPACE,
      hookwatch,
      owner: owner.account.address,
      defaultWallet: owner.account.address,
      expiry,
      knownAgentIds: opts.knownAgentIds,
      log,
    })
  }

  const seedMock = router.mock && opts.seed !== false
  if (seedMock) {
    const lastBlock = BigInt(await client.getBlockNumber())
    const seed = async (hook: Address, clean: bigint, shortfalls: bigint, worst: bigint, block: bigint) => {
      const hash = await owner.client.writeContract({
        address: hookwatch,
        abi: mockHookWatchAbi,
        functionName: 'seed',
        args: [hook, clean, shortfalls, worst, block],
      })
      await client.waitForTransactionReceipt({ hash })
    }
    await seed(SEED_HOOKS.honest, 12n, 0n, 0n, 0n)
    await seed(SEED_HOOKS.malicious, 3n, 2n, 712n, lastBlock)
    await seed(SEED_HOOKS.fresh, 0n, 0n, 0n, 0n)

    const proof = async (hook: Address, quoted: bigint, settled: bigint) => {
      const hash = await owner.client.writeContract({
        address: hookwatch,
        abi: mockHookWatchAbi,
        functionName: 'seedProof',
        args: [hook, `0x${'11'.repeat(32)}`, owner.account.address, true, 1_000_000n, quoted, settled, lastBlock],
      })
      await client.waitForTransactionReceipt({ hash })
    }
    await proof(SEED_HOOKS.malicious, 1_000_000n, 950_000n) // id 0
    await proof(SEED_HOOKS.malicious, 2_000_000n, 1_850_000n) // id 1
    await proof(SEED_HOOKS.honest, 1_000_000n, 1_000_000n) // id 2
    log(`[setup] seeded 3 hooks + 3 proofs`)
  }

  const deployment: EnsDeployment = {
    chainId,
    rpcUrl,
    rootName: ROOT_NAME,
    rootRegistry: ENS_SEPOLIA.ethRegistry,
    resolver,
    hooksRegistry,
    hookRegistry,
    hookwatch,
    owner: owner.account.address,
    keeper: keeper.account.address,
  }

  // Mock setup only syncs the data it seeded; the real router is always synced
  // (the keeper writes nothing for hooks whose records already match).
  // Once the live HookStatusResolver answers hook names, static keeper records are
  // dead weight: writing them costs gas and registering new subnames with the old
  // resolver would shadow the wildcard. Keep any existing file fields when rewriting.
  const outPath = resolve(process.cwd(), opts.writeDeploymentPath ?? (live ? LIVE_DEPLOYMENTS_FILE : DEPLOYMENTS_FILE))
  const existing: Record<string, unknown> = existsSync(outPath)
    ? (JSON.parse(readFileSync(outPath, 'utf8')) as Record<string, unknown>)
    : {}
  const liveResolver =
    typeof existing.statusResolver === 'string' &&
    String(existing.hookwatch ?? '').toLowerCase() === String(hookwatch).toLowerCase()
      ? (existing.statusResolver as string)
      : undefined
  if (liveResolver) {
    log(`[setup] hook names answered live by ${liveResolver}; keeper sync skipped`)
  } else if (seedMock || !router.mock) {
    const config: KeeperConfig = {
      ...deployment,
      privateKey: keeperKey,
      universalResolver: ENS_SEPOLIA.universalResolver,
      onTx,
    }
    const results = await syncAll(config)
    for (const r of results) {
      log(`[setup] synced ${r.name} -> ${r.status}${r.changed ? '' : ' (unchanged)'}`)
    }
  }

  if (opts.writeDeployment !== false) {
    // A statusResolver only belongs to the router it was deployed for.
    const kept = liveResolver ? existing : { ...existing, statusResolver: undefined }
    writeFileSync(outPath, `${JSON.stringify({ ...kept, ...deployment }, null, 2)}\n`)
    log(`[setup] wrote ${outPath}`)
  }

  return {
    ...deployment,
    hooksNamespace: HOOKS_NAMESPACE,
    ownerPrivateKey: ownerKey,
    keeperPrivateKey: keeperKey,
    live,
    seats,
  }
}

/** Anvil-fork path used by the CLI, spike and tests. */
export function setupLocal(opts: SetupOptions = {}): Promise<LocalSetup> {
  return provision({ ...opts, live: false })
}

async function main() {
  // --mock: deploy and seed MockHookWatch when no router is deployed. Otherwise
  // the real router from HOOKWATCH_ADDRESS / the repo deployment file is required.
  const setup = await setupLocal(
    process.argv.includes('--mock') ? { hookwatch: 'mock', seats: true } : { seats: true },
  )
  console.log('')
  console.log(JSON.stringify(setup, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2))
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('[setup] FAILED')
    console.error(err)
    process.exit(1)
  })
}
