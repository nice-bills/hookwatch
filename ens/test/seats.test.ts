import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type Address } from 'viem'
import { ensureAnvil, type AnvilHandle } from '../src/anvil'
import { ANVIL_SECRETS, ERC8004, HOOKS_NAMESPACE, RECORD_KEYS, ROOT_NAME, YEAR } from '../src/config'
import { permissionedRegistryAbi } from '../src/abis'
import { probeIdentityRegistry } from '../src/erc8004'
import { createEnsPublicClient, createEnsWalletClient } from '../src/client'
import { readAddress, readText } from '../src/ensv2'
import { lookupHookStatus } from '../src/lookup'
import {
  SEATS,
  agentRegistrationKey,
  ensureSeats,
  erc7930Address,
  rootRecords,
  seatName,
  seatRecords,
} from '../src/seats'
import { SEED_HOOKS, setupLocal, type LocalSetup } from '../src/setup'

let anvil: AnvilHandle
let setup: LocalSetup
let client: ReturnType<typeof createEnsPublicClient>
const savedEnv: Record<string, string | undefined> = {}

beforeAll(async () => {
  for (const key of ['CANARY_ADDRESS', 'TRADER_ADDRESS', 'CANARY_AGENT_ENDPOINT', 'TRADER_AGENT_ENDPOINT', 'CANARY_AGENT_ID', 'TRADER_AGENT_ID']) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  // Pinned before the live hookwatch.eth registration, so the fork starts from a clean name.
  anvil = await ensureAnvil({ forkUrl: process.env.TEST_FORK_RPC ?? 'https://sepolia.gateway.tenderly.co', forkBlockNumber: 12_275_130n })
  setup = await setupLocal({ rpcUrl: anvil.rpcUrl, hookwatch: 'mock', writeDeployment: false, seats: true })
  client = createEnsPublicClient(anvil.rpcUrl)
}, 240_000)

afterAll(async () => {
  await anvil?.stop()
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('seat naming + records (pure)', () => {
  test('two seats: canary and trader', () => {
    expect(SEATS.map((s) => s.label)).toEqual(['canary', 'trader'])
    expect(seatName('canary', 'hookwatch.eth')).toBe('canary.hookwatch.eth')
  })

  test('ERC-7930 encoding matches the ENSIP-25 worked example', () => {
    // Spec example: Ethereum mainnet registry + chainId 1.
    expect(erc7930Address(1, '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432')).toBe(
      '0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432',
    )
    // Sepolia (chain 11155111 = 0xaa36a7).
    expect(erc7930Address(11155111, ERC8004.identityRegistry)).toBe(
      '0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e',
    )
  })

  test('ENSIP-25 keys carry registry + agentId in both forms', () => {
    expect(agentRegistrationKey(ERC8004.identityRegistry, 7n, 'erc7930')).toBe(
      'agent-registration[0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e][7]',
    )
    expect(agentRegistrationKey(ERC8004.identityRegistry, 7n, 'address')).toBe(
      `agent-registration[${ERC8004.identityRegistry}][7]`,
    )
  })

  test('seat records describe the agent, wallet and mode', () => {
    const def = SEATS[0]!
    const records = seatRecords({
      def,
      rootName: ROOT_NAME,
      hooksNamespace: HOOKS_NAMESPACE,
      hookwatch: SEED_HOOKS.honest,
      wallet: '0x00000000000000000000000000000000000000e1' as Address,
      url: 'https://example.test/agents/canary',
      endpoint: 'https://example.test/agents/canary/endpoint',
      agentId: 42n,
    })
    expect(records[RECORD_KEYS.agentContext]).toContain('0x00000000000000000000000000000000000000e1')
    expect(records[RECORD_KEYS.agentContext]).toContain(def.mode)
    expect(records[RECORD_KEYS.agentEndpoint]).toBe('https://example.test/agents/canary/endpoint')
    expect(records[RECORD_KEYS.url]).toBe('https://example.test/agents/canary')
    expect(records[RECORD_KEYS.description]).toBe(def.description)
    expect(records[RECORD_KEYS.agentId]).toBe('42')
    expect(records[agentRegistrationKey(ERC8004.identityRegistry, 42n, 'erc7930')]).toBe('1')
    expect(records[agentRegistrationKey(ERC8004.identityRegistry, 42n, 'address')]).toBe('1')
  })

  test('root records name the router, chain and lookup rule', () => {
    const records = rootRecords({
      rootName: ROOT_NAME,
      hooksNamespace: HOOKS_NAMESPACE,
      hookwatch: SEED_HOOKS.honest,
      url: 'https://example.test',
    })
    expect(records[RECORD_KEYS.router].toLowerCase()).toBe(SEED_HOOKS.honest.toLowerCase())
    expect(records[RECORD_KEYS.chain]).toBe('11155111')
    expect(records[RECORD_KEYS.url]).toBe('https://example.test')
    expect(records[RECORD_KEYS.agentContext]).toContain(HOOKS_NAMESPACE)
    expect(records[RECORD_KEYS.agentContext]).toContain('hookwatch.status')
    // Pools come from deployments/11155111.json by default.
    const pools = JSON.parse(records[RECORD_KEYS.pools]!) as { label: string }[]
    expect(pools.map((p) => p.label)).toEqual([
      'no hook',
      'disclosed 0.30% fee hook',
      'planted quote-dodging hook',
    ])
  })

  test('root records accept an explicit pools deployment', () => {
    const records = rootRecords({
      rootName: ROOT_NAME,
      hooksNamespace: HOOKS_NAMESPACE,
      hookwatch: SEED_HOOKS.honest,
      pools: { pools: {} },
    })
    expect(records[RECORD_KEYS.pools]).toBe('[]')
  })
})

describe('seats on the fork', () => {
  test('canary + trader are registered under the root with a resolver', async () => {
    for (const def of SEATS) {
      const name = seatName(def.label, ROOT_NAME)
      const resolver = await client.readContract({
        address: setup.hooksRegistry,
        abi: permissionedRegistryAbi,
        functionName: 'getResolver',
        args: [def.label],
      })
      expect(resolver.toLowerCase()).toBe(setup.resolver.toLowerCase())
      const context = await readText(client, name, RECORD_KEYS.agentContext)
      expect(context).toContain(setup.owner)
      expect(context).toContain(def.mode)
    }
  }, 60_000)

  test('each seat has url, description, agent-id, addr and an ENSIP-25 link', async () => {
    for (const seat of setup.seats) {
      const [url, description, agentId, endpoint, address, erc7930, plain] = await Promise.all([
        readText(client, seat.name, RECORD_KEYS.url),
        readText(client, seat.name, RECORD_KEYS.description),
        readText(client, seat.name, RECORD_KEYS.agentId),
        readText(client, seat.name, RECORD_KEYS.agentEndpoint),
        readAddress(client, seat.name),
        seat.agentId == null ? null : readText(client, seat.name, agentRegistrationKey(ERC8004.identityRegistry, seat.agentId, 'erc7930')),
        seat.agentId == null ? null : readText(client, seat.name, agentRegistrationKey(ERC8004.identityRegistry, seat.agentId, 'address')),
      ])
      expect(url).toBeTruthy()
      expect(description).toBeTruthy()
      expect([null, '']).toContain(endpoint)
      expect(agentId).toBe(seat.agentId!.toString())
      expect(address?.toLowerCase()).toBe(seat.address.toLowerCase())
      expect(erc7930).toBe('1')
      expect(plain).toBe('1')
    }
  }, 60_000)

  test('ERC-8004 Identity Registry on Sepolia supports register(string)', async () => {
    const probe = await probeIdentityRegistry(client, ERC8004.identityRegistry, setup.owner)
    expect(probe.deployed).toBe(true)
    expect(probe.registerUri || probe.registerNoArg).toBe(true)
  }, 60_000)

  test('a second ensureSeats run is idempotent (no transactions, same ids)', async () => {
    const wallet = createEnsWalletClient(setup.ownerPrivateKey, anvil.rpcUrl)
    const ctx = { client, wallet }
    const opts = {
      ctx,
      registry: setup.hooksRegistry,
      resolver: setup.resolver,
      rootName: ROOT_NAME,
      hooksNamespace: HOOKS_NAMESPACE,
      hookwatch: setup.hookwatch,
      owner: setup.owner,
      defaultWallet: setup.owner,
      expiry: BigInt(Math.floor(Date.now() / 1000)) + 5n * YEAR,
    }

    const before = await client.getTransactionCount({ address: setup.owner })
    const again = await ensureSeats(opts)
    const after = await client.getTransactionCount({ address: setup.owner })

    expect(after).toBe(before)
    expect(again.every((s) => s.changed === false)).toBe(true)
    expect(again.map((s) => s.agentId)).toEqual(setup.seats.map((s) => s.agentId))
  }, 90_000)

  test('CANARY_ADDRESS + CANARY_AGENT_ENDPOINT override the seat wallet and endpoint', async () => {
    const other = createEnsWalletClient(ANVIL_SECRETS[2], anvil.rpcUrl).account.address
    process.env.CANARY_ADDRESS = other
    process.env.CANARY_AGENT_ENDPOINT = 'https://example.test/canary/endpoint'
    try {
      const wallet = createEnsWalletClient(setup.ownerPrivateKey, anvil.rpcUrl)
      const [seat] = await ensureSeats({
        ctx: { client, wallet },
        registry: setup.hooksRegistry,
        resolver: setup.resolver,
        rootName: ROOT_NAME,
        hooksNamespace: HOOKS_NAMESPACE,
        hookwatch: setup.hookwatch,
        owner: setup.owner,
        defaultWallet: setup.owner,
        expiry: BigInt(Math.floor(Date.now() / 1000)) + 5n * YEAR,
      })
      expect(seat!.address.toLowerCase()).toBe(other.toLowerCase())
      expect(await readText(client, seat!.name, RECORD_KEYS.agentEndpoint)).toBe(
        'https://example.test/canary/endpoint',
      )
      expect((await readAddress(client, seat!.name))?.toLowerCase()).toBe(other.toLowerCase())
    } finally {
      delete process.env.CANARY_ADDRESS
      delete process.env.CANARY_AGENT_ENDPOINT
    }
  }, 90_000)

  test('hook names still resolve next to the agent seats', async () => {
    expect(await lookupHookStatus(SEED_HOOKS.malicious, { rpcUrl: anvil.rpcUrl })).toMatchObject({
      status: 'flagged',
      shortfalls: 2,
    })
  }, 60_000)
})
