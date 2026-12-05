import { RECORD_KEYS } from './config'

/** The on-chain Hook Watch record mirrored into ENS text records. */
export const TEXT_KEYS = RECORD_KEYS

export const AGENT_CONTEXT_KEY = RECORD_KEYS.agentContext

export interface HookRecordLike {
  cleanTrades: bigint
  shortfalls: bigint
  worstGapBps: bigint
  lastShortfallBlock: bigint
}

export interface HookStatus {
  /** Derived from shortfalls: any shortfall means flagged. */
  status: 'clean' | 'flagged'
  clean: number
  shortfalls: number
  worstGapBps: number
  lastProof: number
  name?: string
}

/** True when the on-chain record says the hook paid less than quoted at least once. */
export function isFlaggedRecord(rec: Pick<HookRecordLike, 'shortfalls'>): boolean {
  return rec.shortfalls > 0n
}

/** Mirror an on-chain record into the exact ENS text records the lane publishes. */
export function recordToTexts(rec: HookRecordLike, lastProofId: bigint | number): Record<string, string> {
  return {
    [TEXT_KEYS.status]: isFlaggedRecord(rec) ? 'flagged' : 'clean',
    [TEXT_KEYS.clean]: rec.cleanTrades.toString(),
    [TEXT_KEYS.shortfalls]: rec.shortfalls.toString(),
    [TEXT_KEYS.worstGapBps]: rec.worstGapBps.toString(),
    [TEXT_KEYS.lastProof]: lastProofId.toString(),
  }
}

export const AGENT_CONTEXT = [
  '# Hook Watch',
  '',
  'Hook Watch is a Uniswap v4 swap router that proves, in the same transaction,',
  'whether a hooked pool paid what the official v4 Quoter promised at identical',
  'state. Each hook it has seen gets a subname under hooks.hookwatch.eth whose',
  'hookwatch.* text records mirror its on-chain record (status, clean trades,',
  'shortfalls, worst gap in bps, last proof id). Agents resolve hookwatch.status',
  'and refuse to route through a flagged hook.',
].join('\n')

const int = (value: string | null | undefined): number => {
  if (value == null || value === '') return 0
  const n = Number.parseInt(value, 10)
  return Number.isFinite(n) ? n : 0
}

/**
 * Parse the text records back into a status object. Returns null when the name
 * has no `hookwatch.status` record, i.e. Hook Watch has never seen this hook.
 */
export function textsToStatus(texts: Partial<Record<string, string | null>>): HookStatus | null {
  const rawStatus = texts[TEXT_KEYS.status]
  if (rawStatus !== 'clean' && rawStatus !== 'flagged') return null
  return {
    status: rawStatus,
    clean: int(texts[TEXT_KEYS.clean]),
    shortfalls: int(texts[TEXT_KEYS.shortfalls]),
    worstGapBps: int(texts[TEXT_KEYS.worstGapBps]),
    lastProof: int(texts[TEXT_KEYS.lastProof]),
  }
}
