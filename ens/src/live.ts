/**
 * Live mode: the same setup + keeper flow, on a real network.
 *
 *   RPC_URL=https://sepolia.gateway.tenderly.co \
 *   HOOKWATCH_KEY_FILE=/secure/path/sepolia.key \
 *   bun src/live.ts
 *
 * Differences from the fork path (`bun src/setup.ts`):
 *   - the wallet comes from a private key FILE whose path is in
 *     HOOKWATCH_KEY_FILE (never logged, never copied);
 *   - RPC_URL is required (no localhost fallback);
 *   - chainId 1 (Ethereum mainnet) is always refused;
 *   - no anvil_* / evm_* calls: no funding, no delegation clearing, no clock
 *     jump. The .eth commit/reveal really waits MIN_COMMITMENT_AGE, printing a
 *     countdown;
 *   - every transaction is printed with a Sepolia Etherscan link;
 *   - MockUSDC is minted for the registration fee (the test token has public
 *     mint);
 *   - idempotent: an existing hookwatch.eth owned by this wallet, existing
 *     registry proxies, seats and unchanged records are reused, so a re-run
 *     succeeds and sends only the transactions that are still needed.
 *
 * HOOKWATCH_ALLOW_ANVIL=1 is a fork-test-only escape hatch: it re-enables the
 * anvil_* / evm_* helpers so `bun test` can drive this exact file against a
 * local Sepolia fork without waiting 60s for each commit. Live mode never sets
 * it, and it never permits chainId 1.
 */
import { existsSync, readFileSync } from 'node:fs'
import { type Address } from 'viem'
import { ETHERSCAN_TX, ENS_SEPOLIA } from './config'
import { createEnsPublicClient } from './client'
import { provision, type LocalSetup } from './setup'

const KEY_RE = /^[0-9a-fA-F]{64}$/

export interface LiveOptions {
  rpcUrl?: string
  keyFile?: string
  hookwatch?: Address
  allowAnvil?: boolean
  writeDeployment?: boolean
  log?: (message: string) => void
}

/**
 * Read a 32-byte private key from a file. Accepts the bare `0x...` hex form or
 * a small JSON object with `privateKey` / `private_key` / `key`.
 *
 * The contents are never logged and never written anywhere else.
 */
export function readPrivateKeyFile(path: string): `0x${string}` {
  if (!existsSync(path)) throw new Error(`HOOKWATCH_KEY_FILE does not exist: ${path}`)
  const raw = readFileSync(path, 'utf8').trim()
  if (!raw) throw new Error(`key file is empty: ${path}`)

  let candidate = raw.replace(/^["']|["']$/g, '')
  if (raw.startsWith('{')) {
    let json: Record<string, unknown>
    try {
      json = JSON.parse(raw) as Record<string, unknown>
    } catch {
      throw new Error(`key file is not valid JSON: ${path}`)
    }
    const value = json.privateKey ?? json.private_key ?? json.key
    if (typeof value !== 'string') throw new Error(`key file JSON has no privateKey field: ${path}`)
    candidate = value.trim()
  }
  const hex = candidate.startsWith('0x') || candidate.startsWith('0X') ? candidate.slice(2) : candidate
  if (!KEY_RE.test(hex)) throw new Error(`key file does not contain a 32-byte hex private key: ${path}`)
  return `0x${hex}` as `0x${string}`
}

/** Refuse mainnet before any setup transaction is built. */
export function assertLiveChain(chainId: number): void {
  if (chainId === 1) throw new Error('refusing chainId 1 (Ethereum mainnet): live mode targets Sepolia only')
  if (chainId !== ENS_SEPOLIA.chainId) {
    throw new Error(`expected Sepolia (11155111), got ${chainId}`)
  }
}

async function refuseMainnet(rpcUrl: string) {
  const client = createEnsPublicClient(rpcUrl)
  assertLiveChain(await client.getChainId())
}

export async function runLive(opts: LiveOptions = {}): Promise<LocalSetup> {
  const rpcUrl = opts.rpcUrl ?? process.env.RPC_URL
  if (!rpcUrl) throw new Error('RPC_URL is required in live mode (no localhost fallback)')

  const keyFile = opts.keyFile ?? process.env.HOOKWATCH_KEY_FILE
  if (!keyFile) throw new Error('HOOKWATCH_KEY_FILE is required in live mode')
  const privateKey = readPrivateKeyFile(keyFile)

  const allowAnvil = opts.allowAnvil ?? process.env.HOOKWATCH_ALLOW_ANVIL === '1'
  const log = opts.log ?? ((message: string) => console.log(message))

  await refuseMainnet(rpcUrl)

  if (allowAnvil) {
    const localRpc = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(rpcUrl)
    if (!localRpc) {
      throw new Error('HOOKWATCH_ALLOW_ANVIL is fork-test only: refusing anvil helpers on a non-local RPC')
    }
    log(`[live] FORK TEST MODE: anvil_* / evm_* helpers enabled on ${rpcUrl} (never for a real run)`)
  }

  log(`[live] network Sepolia (11155111) via ${rpcUrl}`)

  const setup = await provision({
    rpcUrl,
    live: true,
    allowAnvil,
    seats: true,
    ownerKey: privateKey,
    keeperKey: privateKey,
    hookwatch: opts.hookwatch,
    writeDeployment: opts.writeDeployment,
    onTx: (hash, label) => log(`[live] tx ${label}: ${ETHERSCAN_TX(hash)}`),
    log,
  })

  log('')
  log(`[live] root ${setup.rootName} -> resolver ${setup.resolver}`)
  log(`[live] hooks registry ${setup.hooksRegistry}`)
  log(`[live] hook registry ${setup.hookRegistry}`)
  log(`[live] router ${setup.hookwatch}`)
  for (const seat of setup.seats) {
    const identity = seat.agentId == null ? 'no ERC-8004 link' : `ERC-8004 agent ${seat.agentId}`
    log(`[live] seat ${seat.name} -> wallet ${seat.address} (${identity})`)
  }
  log(`[live] owner ${setup.owner}`)
  log('[live] OK')
  return setup
}

async function main() {
  await runLive()
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('[live] FAILED')
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
