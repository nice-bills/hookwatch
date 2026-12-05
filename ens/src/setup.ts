/**
 * Local end-to-end setup on an anvil fork of Sepolia.
 *
 *   anvil --fork-url https://ethereum-sepolia-rpc.publicnode.com --port 8548
 *   cd ens && bun src/setup.ts
 *
 * It registers hookwatch.eth with a fresh ENSv2 PermissionedResolver, builds the
 * hooks.hookwatch.eth subregistry tree, grants the keeper only ROLE_SET_TEXT
 * (+ ROLE_REGISTRAR on the hooks registry), and runs the keeper once.
 *
 * The mirrored router is the real HookWatch when `HOOKWATCH_ADDRESS` is set or
 * the repo's `deployments/11155111.json` has a `hookWatch` field (the deploy lane
 * writes it). Only tests / a checkout with no deployment get a seeded
 * MockHookWatch. Idempotent on a persistent fork: an existing hookwatch.eth
 * owned by the same account is reused.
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
  OWNER_PRIVATE_KEY,
  ROOT_NAME,
  RECORD_KEYS,
  REGISTRY_ROLE,
  RESOLVER_ROLE,
  RPC_URL,
  YEAR,
  KEEPER_PRIVATE_KEY,
} from './config'
import {
  ethRegistrarAbi,
  mockHookWatchAbi,
  permissionedRegistryAbi,
  permissionedResolverAbi,
} from './abis'
import { createEnsPublicClient, createEnsWalletClient, expectContract, rpc, type EnsClient } from './client'
import {
  clearDelegation,
  deployResolver,
  deployUserRegistry,
  fund,
  mintTestUsdc,
  registerEthName,
  registerLabel,
  setSubregistry,
  setTextRecords,
  type TxContext,
} from './ensv2'
import { loadKeeperConfig, syncAll, type EnsDeployment } from './keeper'
import { CLEAN_GUARANTEE } from './records'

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

export function rootAgentContext(rootName = ROOT_NAME): string {
  return [
    'Hook Watch: a Uniswap v4 swap router that proves, in the same transaction, whether a hooked',
    'pool paid what the official v4 Quoter quoted at identical pre-swap state (quoted vs settled).',
    '',
    `Per-hook records live under ${HOOKS_NAMESPACE}: <hook-address-without-0x>.${HOOKS_NAMESPACE}.`,
    'Read hookwatch.status ("clean" | "flagged"), hookwatch.clean, hookwatch.shortfalls,',
    'hookwatch.worst-gap-bps and hookwatch.last-proof. Refuse to route through a flagged hook.',
    '',
    CLEAN_GUARANTEE,
    '',
    `Records are kept by the Hook Watch ENS keeper from IHookWatch on Ethereum Sepolia. Root: ${rootName}.`,
  ].join('\n')
}

export interface SetupOptions {
  rpcUrl?: string
  /** Write deployments.local.json (default true). */
  writeDeployment?: boolean
  /** Seed MockHookWatch and run the keeper (default true). */
  seed?: boolean
  /**
   * Which router to mirror: an address (the real HookWatch) or `'mock'` (deploy
   * and seed MockHookWatch). Default: HOOKWATCH_ADDRESS, then the repo
   * deployment file, then the mock.
   */
  hookwatch?: Address | 'mock'
  /** Deployment JSON to read `hookWatch` from; `null` disables the file lookup. */
  deploymentFile?: string | null
}

export interface ResolvedRouter {
  /** Address of the real HookWatch, when one was resolved. */
  address?: Address
  /** True when setup should deploy and seed MockHookWatch. */
  mock: boolean
  source: 'option' | 'env' | 'deployment' | 'mock'
}

/** Read the real HookWatch address the deploy lane recorded, if any. */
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
}

async function state(client: EnsClient, registry: Address, anyId: bigint) {
  const s = await client.readContract({
    address: registry,
    abi: permissionedRegistryAbi,
    functionName: 'getState',
    args: [anyId],
  })
  return { status: s.status, expiry: s.expiry, latestOwner: s.latestOwner, tokenId: s.tokenId, resource: s.resource }
}

export async function setupLocal(opts: SetupOptions = {}): Promise<LocalSetup> {
  const rpcUrl = opts.rpcUrl ?? RPC_URL
  const client = createEnsPublicClient(rpcUrl)
  const chainId = await client.getChainId()
  if (chainId !== ENS_SEPOLIA.chainId) {
    throw new Error(`expected Sepolia (11155111) on ${rpcUrl}, got ${chainId}`)
  }

  const owner = createEnsWalletClient(OWNER_PRIVATE_KEY, rpcUrl)
  const keeper = createEnsWalletClient(KEEPER_PRIVATE_KEY, rpcUrl)
  const ctx: TxContext = { client, wallet: owner }

  const balance = await client.getBalance({ address: owner.account.address })
  if (balance < parseEther('1')) await fund(client, owner.account.address, '1000')
  if ((await client.getBalance({ address: keeper.account.address })) < parseEther('1')) {
    await fund(client, keeper.account.address, '1000')
  }
  // Sepolia test EOAs may carry EIP-7702 delegation code; ERC1155 minting then
  // treats them as contracts. Strip it on the fork.
  await clearDelegation(client, owner.account.address)
  await clearDelegation(client, keeper.account.address)
  // anvil_setBalance only works on a fork; on Sepolia this line never runs.
  console.log(`[setup] owner ${owner.account.address} (${formatEther(await client.getBalance({ address: owner.account.address }))} ETH)`)

  const [rootLabel, ...rest] = ROOT_NAME.split('.')
  if (!rootLabel || rest.join('.') !== 'eth') throw new Error(`HOOKWATCH_ROOT must be a 2LD .eth name, got ${ROOT_NAME}`)

  await mintTestUsdc(ctx, owner.account.address)

  // 1. Per-account PermissionedResolver.
  let resolver = await deployResolver(ctx, owner.account.address)
  console.log(`[setup] resolver ${resolver}`)

  // 2. hookwatch.eth through the ENSv2 ETHRegistrar (commit / reveal).
  const available = await client.readContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'isAvailable',
    args: [rootLabel],
  })
  let rootTokenId: bigint
  if (available) {
    rootTokenId = await registerEthName(ctx, {
      label: rootLabel,
      owner: owner.account.address,
      resolver,
      duration: YEAR,
    })
    console.log(`[setup] registered ${ROOT_NAME}`)
  } else {
    const existingOwner = await client.readContract({
      address: ENS_SEPOLIA.ethRegistry,
      abi: permissionedRegistryAbi,
      functionName: 'findOwner',
      args: [rootLabel],
    })
    if (existingOwner.toLowerCase() !== owner.account.address.toLowerCase()) {
      throw new Error(
        `${ROOT_NAME} is already owned by ${existingOwner} on this fork; restart anvil for a fresh fork or set HOOKWATCH_ROOT`,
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
    console.log(`[setup] reusing ${ROOT_NAME} -> resolver ${resolver}`)
  }

  const rootState = await state(client, ENS_SEPOLIA.ethRegistry, rootTokenId)
  const expiry = rootState.expiry > BigInt(Math.floor(Date.now() / 1000)) + 2n * YEAR
    ? rootState.expiry
    : BigInt(Math.floor(Date.now() / 1000)) + 5n * YEAR

  // 3. hooks.hookwatch.eth subtree:
  //    ETHRegistry(hookwatch.eth) --subregistry--> hooksRegistry(U)
  //    U("hooks") --subregistry--> hookRegistry(H) --one reserved label per hook--> resolver
  const hooksRegistry = await deployUserRegistry(ctx, owner.account.address, ROOT_NAME)
  console.log(`[setup] hooks registry ${hooksRegistry}`)

  const currentSubregistry = await client.readContract({
    address: ENS_SEPOLIA.ethRegistry,
    abi: permissionedRegistryAbi,
    functionName: 'getSubregistry',
    args: [rootLabel],
  })
  if (currentSubregistry === '0x0000000000000000000000000000000000000000') {
    await setSubregistry(ctx, ENS_SEPOLIA.ethRegistry, rootTokenId, hooksRegistry)
    console.log(`[setup] attached ${hooksRegistry} as subregistry of ${ROOT_NAME}`)
  } else if (currentSubregistry.toLowerCase() !== hooksRegistry.toLowerCase()) {
    throw new Error(`subregistry of ${ROOT_NAME} is already ${currentSubregistry}; restart anvil or set HOOKWATCH_ROOT`)
  }

  const hookRegistry = await deployUserRegistry(ctx, owner.account.address, HOOKS_NAMESPACE)
  console.log(`[setup] hook registry ${hookRegistry}`)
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
    console.log(`[setup] reserved ${HOOKS_NAMESPACE} in ${hooksRegistry}`)
  }

  // 4. Root-level ENSIP-26 agent context.
  await setTextRecords(ctx, resolver, ROOT_NAME, {
    [RECORD_KEYS.agentContext]: rootAgentContext(ROOT_NAME),
  })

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
  }
  console.log(`[setup] granted keeper ${keeper.account.address} ROLE_SET_TEXT + ROLE_REGISTRAR`)

  // 6. Router to mirror: the real HookWatch from HOOKWATCH_ADDRESS or the repo
  //    deployment record; MockHookWatch only for tests / when none exists.
  const router = resolveHookWatch(opts)
  let hookwatch: Address
  if (!router.mock && router.address) {
    await expectContract(client, router.address, `HookWatch (${router.source})`)
    hookwatch = router.address
    console.log(`[setup] using HookWatch ${hookwatch} (${router.source}); no mock seed data`)
  } else {
    hookwatch = await deployMockHookWatch(ctx)
    console.log(`[setup] MockHookWatch ${hookwatch} (no HookWatch deployment found; tests only)`)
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
    console.log(`[setup] seeded 3 hooks + 3 proofs`)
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
  if (seedMock || !router.mock) {
    const config = loadKeeperConfig(deployment)
    const results = await syncAll(config)
    for (const r of results) {
      console.log(`[setup] synced ${r.name} -> ${r.status}${r.changed ? '' : ' (unchanged)'}`)
    }
  }

  if (opts.writeDeployment !== false) {
    const path = resolve(process.cwd(), DEPLOYMENTS_FILE)
    writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`)
    console.log(`[setup] wrote ${path}`)
  }

  return {
    ...deployment,
    hooksNamespace: HOOKS_NAMESPACE,
    ownerPrivateKey: OWNER_PRIVATE_KEY,
    keeperPrivateKey: KEEPER_PRIVATE_KEY,
  }
}

async function main() {
  // setupLocal picks the real HookWatch from HOOKWATCH_ADDRESS or the repo
  // deployment record, and falls back to the seeded mock only when neither exists.
  // --mock: deploy and seed MockHookWatch when no router is deployed. Otherwise the real router is required.
  const setup = await setupLocal(process.argv.includes('--mock') ? { hookwatch: 'mock' } : {})
  console.log('')
  console.log(JSON.stringify(setup, null, 2))
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('[setup] FAILED')
    console.error(err)
    process.exit(1)
  })
}
