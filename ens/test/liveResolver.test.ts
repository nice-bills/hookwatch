import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { ensureAnvil, type AnvilHandle } from '../src/anvil'
import { ENS_SEPOLIA } from '../src/config'
import { assertResolverChain, loadResolverDeployment, runForkResolver, type ResolverDeployment } from '../src/liveResolver'
import { hookLabel } from '../src/names'

const FORK_RPC = process.env.LIVE_RESOLVER_FORK_RPC ?? 'https://sepolia.gateway.tenderly.co'
// A recent pinned block: the live hookwatch.eth / hooks.hookwatch.eth tree exists here.
const FORK_BLOCK = 12_275_808n
const PORT = 8550

let anvil: AnvilHandle
let deployment: ResolverDeployment

beforeAll(async () => {
  anvil = await ensureAnvil({ forkUrl: FORK_RPC, forkBlockNumber: FORK_BLOCK, rpcUrl: `http://127.0.0.1:${PORT}` })
  deployment = loadResolverDeployment('deployments.live.json')
}, 240_000)

afterAll(async () => {
  await anvil?.stop()
})

describe('live resolver guards', () => {
  test('only Sepolia is allowed', () => {
    expect(() => assertResolverChain(1)).toThrow(/mainnet/)
    expect(() => assertResolverChain(8453)).toThrow(/expected Sepolia/)
    expect(() => assertResolverChain(ENS_SEPOLIA.chainId)).not.toThrow()
  })

  test('the live deployment record names the live ENSv2 tree', () => {
    expect(deployment.chainId).toBe(ENS_SEPOLIA.chainId)
    expect(deployment.rootName).toBe('hookwatch.eth')
    expect(deployment.hookwatch).toMatch(/^0x[0-9a-fA-F]{40}$/)
  })
})

describe('fork: wildcard resolver answers live', () => {
  test(
    'unregistered + registered hook names resolve from Hook Radar, and a swap changes the answer',
    async () => {
      const result = await runForkResolver({
        rpcUrl: anvil.rpcUrl,
        deploymentFile: 'deployments.live.json',
        mutate: true,
        log: () => {},
      })

      // (a) never registered as a subname: the parent wildcard answers.
      expect(result.unregistered.status).toBe('unknown')
      expect(result.unregistered.clean).toBe('0')
      expect(result.unregistered.lastProof).toBeNull()
      expect(result.unregistered.address?.toLowerCase()).toBe(
        `0x${result.unregistered.name.slice(0, 40).toLowerCase()}`,
      )

      // (b) the two live hook subnames were reparsed to the new resolver.
      expect(result.pointed.changed).toBeGreaterThanOrEqual(3)
      expect(result.hooks.length).toBe(2)
      const byName = Object.fromEntries(result.hooks.map((h) => [h.name, h]))
      expect(byName[`${hookLabel('0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044')}.hooks.hookwatch.eth`]?.status).toBe('clean')
      const flagged = byName[`${hookLabel('0x191339C561F3cd9e05e71C235859467F3d544044')}.hooks.hookwatch.eth`]
      expect(flagged?.status).toBe('flagged')
      expect(flagged?.lastProof).toBe('3')

      // A guarded swap changes the on-chain record and the ENS answer follows with no keeper.
      expect(result.mutation).toBeDefined()
      expect(result.mutation!.before.shortfalls).toBe('4')
      expect(result.mutation!.after.shortfalls).toBe('5')
      expect(result.mutation!.after.lastProof).toBe('4')
      expect(result.mutation!.after.status).toBe('flagged')
    },
    240_000,
  )
})
