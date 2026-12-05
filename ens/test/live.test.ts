import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { type Address } from 'viem'
import { ensureAnvil, type AnvilHandle } from '../src/anvil'
import { ANVIL_SECRETS, ERC8004, RECORD_KEYS, ROOT_NAME } from '../src/config'
import { erc8004ReadAbi } from '../src/abis'
import { createEnsPublicClient, createEnsWalletClient, rpc } from '../src/client'
import { readText } from '../src/ensv2'
import { assertLiveChain, readPrivateKeyFile } from '../src/live'
import { agentRegistrationKey } from '../src/seats'
import { deployMockHookWatch } from '../src/setup'

const FORK_RPC = process.env.LIVE_TEST_FORK_RPC ?? 'https://sepolia.gateway.tenderly.co'
const FORK_BLOCK = 12_275_380n
const TMP = '/tmp/opencode/hookwatch-live-test'

let anvil: AnvilHandle
let router: Address
const keyPath = `${TMP}/anvil-key`

type RunResult = { code: number; out: string }

function childEnv(overrides: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value
  }
  // Make the child independent of whatever this shell/agent has exported.
  for (const key of [
    'HOOKWATCH_ROOT',
    'HOOKWATCH_NAMESPACE',
    'ANVIL_RPC',
    'SEPOLIA_RPC',
    'CANARY_ADDRESS',
    'TRADER_ADDRESS',
    'CANARY_AGENT_ENDPOINT',
    'TRADER_AGENT_ENDPOINT',
    'CANARY_AGENT_ID',
    'TRADER_AGENT_ID',
    'HOOKWATCH_URL',
  ]) {
    delete env[key]
  }
  return { ...env, ...overrides }
}

function runLive(overrides: Record<string, string>): RunResult {
  const proc = Bun.spawnSync([process.execPath, 'src/live.ts'], {
    cwd: `${import.meta.dir}/..`,
    env: childEnv(overrides),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return { code: proc.exitCode ?? 1, out: `${proc.stdout.toString()}\n${proc.stderr.toString()}` }
}

const txLines = (out: string) => out.split('\n').filter((line) => line.includes('[live] tx'))

beforeAll(async () => {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  writeFileSync(keyPath, `${ANVIL_SECRETS[0]}\n`)

  anvil = await ensureAnvil({ forkUrl: FORK_RPC, forkBlockNumber: FORK_BLOCK })
  const client = createEnsPublicClient(anvil.rpcUrl)
  const wallet = createEnsWalletClient(ANVIL_SECRETS[0], anvil.rpcUrl)
  // The fork's anvil key 0 carries Sepolia's EIP-7702 delegation; a plain EOA
  // is what live mode expects. This is test harness setup, not live.ts.
  await rpc(client, 'anvil_setCode', [wallet.account.address, '0x'])
  router = await deployMockHookWatch({ client, wallet })
}, 240_000)

afterAll(async () => {
  await anvil?.stop()
  rmSync(TMP, { recursive: true, force: true })
})

describe('private key file', () => {
  test('accepts a bare hex key and a JSON object', () => {
    const raw = `${TMP}/raw.key`
    const bare = `${TMP}/bare.key`
    const json = `${TMP}/json.key`
    writeFileSync(raw, `${ANVIL_SECRETS[0]}\n`)
    writeFileSync(bare, `${ANVIL_SECRETS[0].slice(2)}\n`)
    writeFileSync(json, JSON.stringify({ privateKey: ANVIL_SECRETS[0] }))
    expect(readPrivateKeyFile(raw)).toBe(ANVIL_SECRETS[0])
    expect(readPrivateKeyFile(bare)).toBe(ANVIL_SECRETS[0])
    expect(readPrivateKeyFile(json)).toBe(ANVIL_SECRETS[0])
  })

  test('rejects a malformed file without printing its contents', () => {
    const bad = `${TMP}/bad.key`
    writeFileSync(bad, 'not-a-key\n')
    expect(() => readPrivateKeyFile(bad)).toThrow(/32-byte hex private key/)
    expect(() => readPrivateKeyFile(`${TMP}/missing.key`)).toThrow(/does not exist/)
  })
})

describe('chain guard', () => {
  test('refuses mainnet and non-Sepolia chains, accepts Sepolia', () => {
    expect(() => assertLiveChain(1)).toThrow(/refusing chainId 1/)
    expect(() => assertLiveChain(31337)).toThrow(/expected Sepolia/)
    expect(() => assertLiveChain(11155111)).not.toThrow()
  })
})

describe('live mode on a Sepolia fork', () => {
  const env = () => ({
    RPC_URL: anvil.rpcUrl,
    HOOKWATCH_KEY_FILE: keyPath,
    HOOKWATCH_ALLOW_ANVIL: '1',
    HOOKWATCH_ADDRESS: router,
    ENS_LIVE_DEPLOYMENTS: `${TMP}/deployments.live.json`,
  })

  let first: RunResult
  let second: RunResult

  test('first run completes, prints every tx with an Etherscan link, and never leaks the key', () => {
    first = runLive(env())
    if (first.code !== 0) console.error(first.out)
    expect(first.code).toBe(0)
    expect(first.out).toContain('[live] OK')
    expect(first.out).toMatch(/registered hookwatch\.eth|already registered by this wallet/)
    expect(first.out).toContain('canary.hookwatch.eth')
    expect(first.out).toContain('trader.hookwatch.eth')

    const txs = txLines(first.out)
    for (const line of txs) {
      expect(line).toMatch(/https:\/\/sepolia\.etherscan\.io\/tx\/0x[0-9a-f]{64}/)
    }
    if (first.out.includes('registered hookwatch.eth')) expect(txs.length).toBeGreaterThan(0)
    expect(first.out).not.toContain(ANVIL_SECRETS[0])
  }, 300_000)

  test('second run is idempotent: reuses the name and sends no transactions', () => {
    second = runLive(env())
    if (second.code !== 0) console.error(second.out)
    expect(second.code).toBe(0)
    expect(second.out).toContain('already registered by this wallet')
    expect(second.out).toContain('records unchanged')
    expect(txLines(second.out)).toEqual([])
    expect(second.out).not.toContain(ANVIL_SECRETS[0])
  }, 300_000)

  test('the fork holds the seat records and the ENSIP-25 link', async () => {
    const client = createEnsPublicClient(anvil.rpcUrl)
    const name = `canary.${ROOT_NAME}`
    const agentId = (await readText(client, name, RECORD_KEYS.agentId))!
    expect(agentId).toMatch(/^\d+$/)

    const owned = await client.readContract({
      address: ERC8004.identityRegistry,
      abi: erc8004ReadAbi,
      functionName: 'ownerOf',
      args: [BigInt(agentId)],
    })
    expect(owned.toLowerCase()).toBe(
      createEnsWalletClient(ANVIL_SECRETS[0], anvil.rpcUrl).account.address.toLowerCase(),
    )

    expect(await readText(client, name, agentRegistrationKey(ERC8004.identityRegistry, BigInt(agentId), 'erc7930'))).toBe('1')
    expect(await readText(client, name, agentRegistrationKey(ERC8004.identityRegistry, BigInt(agentId), 'address'))).toBe('1')
    expect(await readText(client, ROOT_NAME, RECORD_KEYS.router)).toBeTruthy()
    expect(await readText(client, ROOT_NAME, RECORD_KEYS.chain)).toBe('11155111')
  }, 90_000)
})
