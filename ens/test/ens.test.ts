import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { Address } from 'viem'
import { ensureAnvil, type AnvilHandle } from '../src/anvil'
import {
  ENS_SEPOLIA,
  HOOKS_NAMESPACE,
  RECORD_KEYS,
  REGISTRY_ROLE,
  RESOLVER_ROLE,
  ROOT_NAME,
} from '../src/config'
import { hookWatchAbi, permissionedRegistryAbi } from '../src/abis'
import { createEnsPublicClient, createEnsWalletClient } from '../src/client'
import { keeperRoles, loadKeeperConfig, syncHook } from '../src/keeper'
import { lookupHookStatus } from '../src/lookup'
import { readText, setTextRecords } from '../src/ensv2'
import { hookLabel, hookName } from '../src/names'
import { SEED_HOOKS, setupLocal, type LocalSetup } from '../src/setup'

let anvil: AnvilHandle
let setup: LocalSetup
let client: ReturnType<typeof createEnsPublicClient>

const WILDCARD_HOOK = '0x00000000000000000000000000000000000000dd' as Address

beforeAll(async () => {
  anvil = await ensureAnvil()
  setup = await setupLocal({ rpcUrl: anvil.rpcUrl })
  client = createEnsPublicClient(anvil.rpcUrl)
}, 240_000)

afterAll(async () => {
  await anvil?.stop()
})

describe('names', () => {
  test('hook label and name follow <hook>.hooks.hookwatch.eth', () => {
    expect(hookLabel('0xABCDEF0000000000000000000000000000000001')).toBe(
      'abcdef0000000000000000000000000000000001',
    )
    expect(hookName('0xABCDEF0000000000000000000000000000000001')).toBe(
      `abcdef0000000000000000000000000000000001.${HOOKS_NAMESPACE}`,
    )
  })

  test('rejects a malformed hook address', () => {
    expect(() => hookLabel('0x1234')).toThrow()
  })
})

describe('ensv2 spike flow (setup)', () => {
  test('hookwatch.eth has a PermissionedResolver and ENSIP-26 agent-context', async () => {
    const resolver = await client.readContract({
      address: ENS_SEPOLIA.ethRegistry,
      abi: permissionedRegistryAbi,
      functionName: 'getResolver',
      args: ['hookwatch'],
    })
    expect(resolver.toLowerCase()).toBe(setup.resolver.toLowerCase())

    const context = await readText(client, ROOT_NAME, RECORD_KEYS.agentContext)
    expect(context).toContain('Hook Watch')
    expect(context).toContain(HOOKS_NAMESPACE)
  }, 60_000)
})

describe('subnames + keeper', () => {
  test('registry hierarchy is hookwatch.eth -> hooks -> per-hook labels', async () => {
    const rootSubregistry = await client.readContract({
      address: ENS_SEPOLIA.ethRegistry,
      abi: permissionedRegistryAbi,
      functionName: 'getSubregistry',
      args: ['hookwatch'],
    })
    expect(rootSubregistry.toLowerCase()).toBe(setup.hooksRegistry.toLowerCase())

    const hooksSubregistry = await client.readContract({
      address: setup.hooksRegistry,
      abi: permissionedRegistryAbi,
      functionName: 'getSubregistry',
      args: ['hooks'],
    })
    expect(hooksSubregistry.toLowerCase()).toBe(setup.hookRegistry.toLowerCase())

    const label = hookLabel(SEED_HOOKS.malicious)
    const [tokenId, resolver] = await Promise.all([
      client.readContract({
        address: setup.hookRegistry,
        abi: permissionedRegistryAbi,
        functionName: 'findTokenId',
        args: [label],
      }),
      client.readContract({
        address: setup.hookRegistry,
        abi: permissionedRegistryAbi,
        functionName: 'getResolver',
        args: [label],
      }),
    ])
    expect(tokenId).not.toBe(0n)
    expect(resolver.toLowerCase()).toBe(setup.resolver.toLowerCase())
  }, 60_000)

  test('lookupHookStatus reads clean + flagged records in one call', async () => {
    const [honest, malicious, fresh] = await Promise.all([
      lookupHookStatus(SEED_HOOKS.honest, { rpcUrl: anvil.rpcUrl }),
      lookupHookStatus(SEED_HOOKS.malicious, { rpcUrl: anvil.rpcUrl }),
      lookupHookStatus(SEED_HOOKS.fresh, { rpcUrl: anvil.rpcUrl }),
    ])

    expect(honest).toMatchObject({ status: 'clean', clean: 12, shortfalls: 0, worstGapBps: 0, lastProof: 0 })
    expect(malicious).toMatchObject({ status: 'flagged', clean: 3, shortfalls: 2, worstGapBps: 712, lastProof: 1 })
    expect(fresh).toMatchObject({ status: 'clean', clean: 0, shortfalls: 0 })
    expect(malicious?.name).toBe(hookName(SEED_HOOKS.malicious))
  }, 60_000)

  test('ENS text records mirror IHookWatch.record exactly', async () => {
    const record = await client.readContract({
      address: setup.hookwatch,
      abi: hookWatchAbi,
      functionName: 'record',
      args: [SEED_HOOKS.malicious],
    })
    const name = hookName(SEED_HOOKS.malicious)
    const [status, clean, shortfalls, worstGap, holder] = await Promise.all([
      readText(client, name, RECORD_KEYS.status),
      readText(client, name, RECORD_KEYS.clean),
      readText(client, name, RECORD_KEYS.shortfalls),
      readText(client, name, RECORD_KEYS.worstGapBps),
      readText(client, name, RECORD_KEYS.lastProof),
    ])
    expect(status).toBe('flagged')
    expect(clean).toBe(record.cleanTrades.toString())
    expect(shortfalls).toBe(record.shortfalls.toString())
    expect(worstGap).toBe(record.worstGapBps.toString())
    expect(holder).toBe('1')
  }, 60_000)

  test('ENSIP-26 agent-context is on every hook name', async () => {
    const context = await readText(client, hookName(SEED_HOOKS.malicious), RECORD_KEYS.agentContext)
    expect(context).toContain(SEED_HOOKS.malicious)
    expect(context).toContain('flagged')
  }, 60_000)

  test('unknown hook returns null instead of a fake clean verdict', async () => {
    expect(await lookupHookStatus('0x00000000000000000000000000000000000000ee', { rpcUrl: anvil.rpcUrl })).toBeNull()
  }, 60_000)

  test('wildcard (ENSIP-10) records resolve without a subname token', async () => {
    // No token is registered for this label in the hooks registry, so the
    // Universal Resolver must fall back to the parent resolver for the subtree.
    const wallet = createEnsWalletClient(setup.ownerPrivateKey, anvil.rpcUrl)
    await setTextRecords({ client, wallet }, setup.resolver, hookName(WILDCARD_HOOK), {
      [RECORD_KEYS.status]: 'clean',
      [RECORD_KEYS.clean]: '1',
      [RECORD_KEYS.shortfalls]: '0',
      [RECORD_KEYS.worstGapBps]: '0',
      [RECORD_KEYS.lastProof]: '0',
    })
    expect(await lookupHookStatus(WILDCARD_HOOK, { rpcUrl: anvil.rpcUrl })).toMatchObject({
      status: 'clean',
      clean: 1,
    })
  }, 60_000)

  test('keeper holds ROLE_SET_TEXT (and registrar) but no dangerous roles', async () => {
    const roles = await keeperRoles(loadKeeperConfig(setup))
    expect(roles.setText).toBe(true)
    expect(roles.registrar).toBe(true)
    expect(roles.setAddress).toBe(false)
    expect(roles.link).toBe(false)
    expect(roles.upgrade).toBe(false)

    expect(RESOLVER_ROLE.SET_TEXT).toBe(16n)
    expect(REGISTRY_ROLE.REGISTRAR).toBe(1n)
  }, 60_000)

  test('keeper updates an existing record and reuses the subname token', async () => {
    const ownerContext = createEnsWalletClient(setup.ownerPrivateKey, anvil.rpcUrl)
    const ownerWallet = ownerContext.client

    // Flag the honest hook (worstGap 250 bps) and re-run the keeper.
    const seedHash = await ownerWallet.writeContract({
      address: setup.hookwatch,
      abi: [
        {
          type: 'function',
          name: 'seed',
          stateMutability: 'nonpayable',
          inputs: [
            { name: 'hook', type: 'address' },
            { name: 'cleanTrades', type: 'uint64' },
            { name: 'shortfalls', type: 'uint64' },
            { name: 'worstGapBps', type: 'uint256' },
            { name: 'lastShortfallBlock', type: 'uint64' },
          ],
          outputs: [],
        },
      ],
      functionName: 'seed',
      args: [SEED_HOOKS.honest, 12n, 1n, 250n, 1n],
    })
    await client.waitForTransactionReceipt({ hash: seedHash })

    const before = await client.readContract({
      address: setup.hookRegistry,
      abi: permissionedRegistryAbi,
      functionName: 'findTokenId',
      args: [hookLabel(SEED_HOOKS.honest)],
    })
    await syncHook(loadKeeperConfig(setup), SEED_HOOKS.honest)
    const after = await client.readContract({
      address: setup.hookRegistry,
      abi: permissionedRegistryAbi,
      functionName: 'findTokenId',
      args: [hookLabel(SEED_HOOKS.honest)],
    })
    expect(after).toBe(before)

    expect(await lookupHookStatus(SEED_HOOKS.honest, { rpcUrl: anvil.rpcUrl })).toMatchObject({
      status: 'flagged',
      shortfalls: 1,
      worstGapBps: 250,
      // proof id 2 was seeded for the honest hook
      lastProof: 2,
    })

  }, 90_000)
})
