import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { RECORD_KEYS } from './config'

/** The on-chain Hook Radar record mirrored into ENS text records. */
export const TEXT_KEYS = RECORD_KEYS

/** One Uniswap v4 pool from the deploy lane's machine-readable record. */
export interface PoolDeployment {
  currency0: string
  currency1: string
  fee: number
  tickSpacing: number
  hooks: string
}

export interface PoolsDeployment {
  pools?: Record<string, PoolDeployment>
}

/** Human labels for the pools the deploy lane knows, keyed by deployment key. */
export const POOL_LABELS: Record<string, string> = {
  noHook: 'no hook',
  disclosedFee: 'disclosed 0.30% fee hook',
  quoteDodging: 'planted quote-dodging hook',
}

const LANE_ROOT = resolve(import.meta.dir, '..')
/** Machine-readable deployment the `deploy` lane writes at the repo root. */
export const REPO_DEPLOYMENT_FILE = resolve(LANE_ROOT, '../deployments/11155111.json')

/** Read the deploy lane's deployment file (pools only; other fields are ignored). */
export function loadPoolsDeployment(file = REPO_DEPLOYMENT_FILE): PoolsDeployment {
  return JSON.parse(readFileSync(file, 'utf8')) as PoolsDeployment
}

/**
 * ENS `hookwatch.pools`: a compact JSON array of {label, currency0, currency1,
 * fee, tickSpacing, hooks} for every pool in the deployment, so any agent can
 * find candidate pools from ENS alone. No whitespace: it is one text record.
 */
export function poolsRecord(deployment: PoolsDeployment): string {
  const pools = Object.entries(deployment.pools ?? {}).map(([key, pool]) => ({
    label: POOL_LABELS[key] ?? key,
    currency0: pool.currency0,
    currency1: pool.currency1,
    fee: pool.fee,
    tickSpacing: pool.tickSpacing,
    hooks: pool.hooks,
  }))
  return JSON.stringify(pools)
}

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
  /** Latest shortfall proof id, or null when the hook has no proof (empty text record). */
  lastProof: number | null
  name?: string
}

/**
 * The limit of the verdict, in the words every agent-context record uses. "clean"
 * is about trades through Hook Radar only; the same hook can treat other routers
 * differently.
 *
 * Kept verbatim (old brand) because it must equal the string baked into the
 * already-deployed `HookStatusResolver` (contracts/src/ens/HookStatusResolver.sol),
 * which answers live hook names.
 */
export const CLEAN_GUARANTEE =
  'clean = paid what the Quoter promised on trades through Hook Watch. A hook can treat other routers differently; route through Hook Watch in Protect mode to get the guarantee.'

/** True when the on-chain record says the hook paid less than quoted at least once. */
export function isFlaggedRecord(rec: Pick<HookRecordLike, 'shortfalls'>): boolean {
  return rec.shortfalls > 0n
}

/**
 * Mirror an on-chain record into the exact ENS text records the lane publishes.
 * `lastProofId` is `null` when the hook has no proof: the record is written as
 * the empty string, never as `0` (0 is a real proof id).
 */
export function recordToTexts(
  rec: HookRecordLike,
  lastProofId: bigint | number | null | undefined,
): Record<string, string> {
  return {
    [TEXT_KEYS.status]: isFlaggedRecord(rec) ? 'flagged' : 'clean',
    [TEXT_KEYS.clean]: rec.cleanTrades.toString(),
    [TEXT_KEYS.shortfalls]: rec.shortfalls.toString(),
    [TEXT_KEYS.worstGapBps]: rec.worstGapBps.toString(),
    [TEXT_KEYS.lastProof]: lastProofId == null ? '' : lastProofId.toString(),
  }
}

export const AGENT_CONTEXT = [
  '# Hook Radar',
  '',
  'Hook Radar is a Uniswap v4 swap router that proves, in the same transaction,',
  'whether a hooked pool paid what the official v4 Quoter promised at identical',
  'state. Each hook it has seen gets a subname under hooks.hookwatch.eth whose',
  'hookwatch.* text records mirror its on-chain record (status, clean trades,',
  'shortfalls, worst gap in bps, last proof id). Agents resolve hookwatch.status',
  'and refuse to route through a flagged hook.',
  '',
  CLEAN_GUARANTEE,
].join('\n')

/**
 * ENSIP-26 `agent-context` for the root name: what Hook Radar is, how any agent
 * looks up any hook by name, and where the machine-readable root records live.
 */
export function rootAgentContext(rootName: string, hooksNamespace: string): string {
  return [
    `# Hook Radar root name: ${rootName}`,
    '',
    'Hook Radar is a Uniswap v4 swap router that proves, in the same transaction, whether a hooked',
    'pool paid what the official v4 Quoter quoted at identical pre-swap state (quoted vs settled).',
    '',
    'How to look up any hook:',
    `  name:    <hook address lowercase, no 0x>.${hooksNamespace}`,
    '  records: hookwatch.status ("clean" | "flagged"), hookwatch.clean, hookwatch.shortfalls,',
    '           hookwatch.worst-gap-bps, hookwatch.last-proof',
    '  rule:    refuse to route through a hook whose hookwatch.status is "flagged".',
    '  read:    hookwatch.router (the Hook Radar router) and hookwatch.chain (11155111).',
    '',
    "hookwatch.pools lists the v4 pools Hook Radar watches; ask the agent-endpoint's find_route tool for the safest one.",
    '',
    'Agent seats live directly under this name (canary, trader) and publish ENSIP-26 agent-context,',
    'agent-endpoint, url, description and an ENSIP-25 agent-registration record linking each seat',
    'to its ERC-8004 identity.',
    '',
    'AI agents: the agent-endpoint record on this name is a read-only MCP server (Streamable HTTP)',
    'with check_hook, get_proof, recent_proofs and about. Add it to any MCP client and call check_hook',
    'before every swap.',
    '',
    CLEAN_GUARANTEE,
    '',
    `Records are kept by the Hook Radar ENS keeper from IHookWatch on Ethereum Sepolia. Root: ${rootName}.`,
  ].join('\n')
}

const int = (value: string | null | undefined): number => {
  if (value == null || value === '') return 0
  const n = Number.parseInt(value, 10)
  return Number.isFinite(n) ? n : 0
}

/** Like `int`, but an absent/empty/garbage proof id means "no proof", not proof 0. */
const intOrNull = (value: string | null | undefined): number | null => {
  if (value == null || value.trim() === '') return null
  const n = Number.parseInt(value, 10)
  return Number.isFinite(n) ? n : null
}

/**
 * Parse the text records back into a status object. Returns null when the name
 * has no `hookwatch.status` record, i.e. Hook Radar has never seen this hook.
 */
export function textsToStatus(texts: Partial<Record<string, string | null>>): HookStatus | null {
  const rawStatus = texts[TEXT_KEYS.status]
  if (rawStatus !== 'clean' && rawStatus !== 'flagged') return null
  return {
    status: rawStatus,
    clean: int(texts[TEXT_KEYS.clean]),
    shortfalls: int(texts[TEXT_KEYS.shortfalls]),
    worstGapBps: int(texts[TEXT_KEYS.worstGapBps]),
    lastProof: intOrNull(texts[TEXT_KEYS.lastProof]),
  }
}
