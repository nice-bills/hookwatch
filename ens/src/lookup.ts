/**
 * One-call ENS lookup for the agents lane.
 *
 *   const verdict = await lookupHookStatus(hook)
 *   if (!verdict || verdict.status === 'flagged') refuseToRoute(hook)
 *
 * Reads the Hook Radar text records through the Universal Resolver, so the same
 * code follows ENSIP-10 wildcard resolution on the ENSv2 PermissionedResolver.
 */
import { getEnsText } from 'viem/ens'
import { ENS_SEPOLIA, HOOKS_NAMESPACE, RPC_URL } from './config'
import { createEnsPublicClient, type EnsClient } from './client'
import { hookName } from './names'
import { TEXT_KEYS, textsToStatus } from './records'

export type HookStatus = 'clean' | 'flagged'

export interface HookLookup {
  status: HookStatus
  clean: number
  shortfalls: number
  worstGapBps: number
  /** Latest shortfall proof id the keeper mirrored, or null when the hook has no proof. */
  lastProof: number | null
  /** The ENS name that answered. */
  name: string
}

export interface LookupOptions {
  client?: EnsClient
  rpcUrl?: string
  universalResolverAddress?: `0x${string}`
  namespace?: string
}

/**
 * Resolve `<hook>.hooks.hookwatch.eth` and return the mirrored Hook Radar record.
 * Returns null when the name has no hookwatch.status record (hook never seen).
 */
export async function lookupHookStatus(hook: string, opts: LookupOptions = {}): Promise<HookLookup | null> {
  const client = opts.client ?? createEnsPublicClient(opts.rpcUrl ?? RPC_URL)
  const name = hookName(hook, opts.namespace ?? HOOKS_NAMESPACE)
  const universalResolverAddress = opts.universalResolverAddress ?? ENS_SEPOLIA.universalResolver

  const read = (key: string) =>
    getEnsText(client as never, { name, key, universalResolverAddress })

  const [status, clean, shortfalls, worstGapBps, lastProof] = await Promise.all([
    read(TEXT_KEYS.status),
    read(TEXT_KEYS.clean),
    read(TEXT_KEYS.shortfalls),
    read(TEXT_KEYS.worstGapBps),
    read(TEXT_KEYS.lastProof),
  ])

  const parsed = textsToStatus({
    [TEXT_KEYS.status]: status,
    [TEXT_KEYS.clean]: clean,
    [TEXT_KEYS.shortfalls]: shortfalls,
    [TEXT_KEYS.worstGapBps]: worstGapBps,
    [TEXT_KEYS.lastProof]: lastProof,
  })
  return parsed ? { ...parsed, name } : null
}

/** True when the ENS record says the hook is unsafe (missing record counts as unknown, not clean). */
export async function isHookFlagged(hook: string, opts: LookupOptions = {}): Promise<boolean> {
  const verdict = await lookupHookStatus(hook, opts)
  return verdict?.status === 'flagged'
}

async function main() {
  const hook = process.argv[2]
  if (!hook || !/^0x[0-9a-fA-F]{40}$/.test(hook)) {
    console.error('usage: bun src/lookup.ts <hook address>')
    process.exit(1)
  }
  const verdict = await lookupHookStatus(hook)
  console.log(JSON.stringify(verdict, null, 2))
  if (!verdict) {
    console.error(`no ENS record for ${hookName(hook)} (hook not seen by Hook Radar)`)
    process.exit(2)
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
