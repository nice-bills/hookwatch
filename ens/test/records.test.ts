import { describe, expect, test } from 'bun:test'
import {
  POOL_LABELS,
  REPO_DEPLOYMENT_FILE,
  loadPoolsDeployment,
  poolsRecord,
  rootAgentContext,
  TEXT_KEYS,
  recordToTexts,
  textsToStatus,
  isFlaggedRecord,
} from '../src/records'

const cleanRecord = { cleanTrades: 12n, shortfalls: 0n, worstGapBps: 0n, lastShortfallBlock: 0n }
const dirtyRecord = { cleanTrades: 7n, shortfalls: 3n, worstGapBps: 42n, lastShortfallBlock: 19n }

describe('recordToTexts', () => {
  test('clean record mirrors every field, with an empty last-proof', () => {
    expect(recordToTexts(cleanRecord, null)).toEqual({
      'hookwatch.status': 'clean',
      'hookwatch.clean': '12',
      'hookwatch.shortfalls': '0',
      'hookwatch.worst-gap-bps': '0',
      'hookwatch.last-proof': '',
    })
  })

  test('proof id 0 is written as "0" (it is a real proof), never as empty', () => {
    expect(recordToTexts(cleanRecord, 0n)['hookwatch.last-proof']).toBe('0')
  })

  test('any shortfall flags the hook', () => {
    expect(isFlaggedRecord(dirtyRecord)).toBe(true)
    const texts = recordToTexts(dirtyRecord, 3n)
    expect(texts['hookwatch.status']).toBe('flagged')
    expect(texts['hookwatch.clean']).toBe('7')
    expect(texts['hookwatch.shortfalls']).toBe('3')
    expect(texts['hookwatch.worst-gap-bps']).toBe('42')
    expect(texts['hookwatch.last-proof']).toBe('3')
  })
})

describe('poolsRecord (hookwatch.pools)', () => {
  const fixture = {
    pools: {
      noHook: {
        currency0: '0x0000000000000000000000000000000000000001',
        currency1: '0x0000000000000000000000000000000000000002',
        fee: 500,
        tickSpacing: 10,
        hooks: '0x0000000000000000000000000000000000000000',
        poolId: '0xdead',
      },
      quoteDodging: {
        currency0: '0x0000000000000000000000000000000000000001',
        currency1: '0x0000000000000000000000000000000000000002',
        fee: 3000,
        tickSpacing: 60,
        hooks: '0x191339C561F3cd9e05e71C235859467F3d544044',
        poolId: '0xbeef',
      },
    },
  }

  test('is a compact JSON array of the six pool fields, no whitespace', () => {
    const value = poolsRecord(fixture)
    expect(value).toBe(
      '[{"label":"no hook","currency0":"0x0000000000000000000000000000000000000001",' +
        '"currency1":"0x0000000000000000000000000000000000000002","fee":500,"tickSpacing":10,' +
        '"hooks":"0x0000000000000000000000000000000000000000"},' +
        '{"label":"planted quote-dodging hook","currency0":"0x0000000000000000000000000000000000000001",' +
        '"currency1":"0x0000000000000000000000000000000000000002","fee":3000,"tickSpacing":60,' +
        '"hooks":"0x191339C561F3cd9e05e71C235859467F3d544044"}]',
    )
    // Canonical JSON.stringify output: compact, no layout whitespace.
    expect(value).toBe(JSON.stringify(JSON.parse(value)))
    expect(value).not.toContain('poolId')
    expect(JSON.parse(value)).toHaveLength(2)
  })

  test('an unknown pool key falls back to its deployment key as the label', () => {
    const value = poolsRecord({
      pools: { experimental: { ...fixture.pools.noHook, fee: 100 } },
    })
    expect((JSON.parse(value) as { label: string }[])[0]!.label).toBe('experimental')
    expect(JSON.parse(value)[0].fee).toBe(100)
  })

  test('no pools publishes an empty array, not a crash', () => {
    expect(poolsRecord({})).toBe('[]')
  })

  test('the repo deployment lists the three Hook Radar pools in order', () => {
    const deployment = loadPoolsDeployment(REPO_DEPLOYMENT_FILE)
    const parsed = JSON.parse(poolsRecord(deployment)) as {
      label: string
      fee: number
      tickSpacing: number
      hooks: string
    }[]
    expect(parsed.map((p) => p.label)).toEqual([
      POOL_LABELS.noHook,
      POOL_LABELS.disclosedFee,
      POOL_LABELS.quoteDodging,
    ])
    expect(parsed.map((p) => p.hooks)).toEqual([
      '0x0000000000000000000000000000000000000000',
      '0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044',
      '0x191339C561F3cd9e05e71C235859467F3d544044',
    ])
    expect(parsed.every((p) => p.fee === 3000 && p.tickSpacing === 60)).toBe(true)
  })
})

describe('rootAgentContext', () => {
  test('points agents at hookwatch.pools and find_route', () => {
    const context = rootAgentContext('hookwatch.eth', 'hooks.hookwatch.eth')
    expect(context).toContain(
      "hookwatch.pools lists the v4 pools Hook Radar watches; ask the agent-endpoint's find_route tool for the safest one.",
    )
  })
})

describe('textsToStatus', () => {
  test('round-trips a record', () => {
    const texts = recordToTexts(dirtyRecord, 3n)
    expect(textsToStatus(texts)).toEqual({
      status: 'flagged',
      clean: 7,
      shortfalls: 3,
      worstGapBps: 42,
      lastProof: 3,
    })
  })

  test('returns null when the hook was never seen', () => {
    expect(textsToStatus({})).toBeNull()
    expect(textsToStatus({ [TEXT_KEYS.clean]: '5' })).toBeNull()
    expect(textsToStatus({ [TEXT_KEYS.status]: 'unknown' })).toBeNull()
    expect(textsToStatus({ [TEXT_KEYS.status]: null })).toBeNull()
  })

  test('missing counters default to zero, garbage does not throw', () => {
    expect(textsToStatus({ [TEXT_KEYS.status]: 'clean' })).toEqual({
      status: 'clean',
      clean: 0,
      shortfalls: 0,
      worstGapBps: 0,
      lastProof: null,
    })
    expect(
      textsToStatus({
        [TEXT_KEYS.status]: 'flagged',
        [TEXT_KEYS.clean]: 'abc',
        [TEXT_KEYS.shortfalls]: '2',
        [TEXT_KEYS.worstGapBps]: '',
      }),
    ).toMatchObject({ status: 'flagged', clean: 0, shortfalls: 2, worstGapBps: 0, lastProof: null })
  })

  test('an empty last-proof means "no proof", not proof id 0', () => {
    expect(textsToStatus({ [TEXT_KEYS.status]: 'clean', [TEXT_KEYS.lastProof]: '' })?.lastProof).toBeNull()
    expect(textsToStatus({ [TEXT_KEYS.status]: 'clean', [TEXT_KEYS.lastProof]: '  ' })?.lastProof).toBeNull()
    expect(textsToStatus({ [TEXT_KEYS.status]: 'clean', [TEXT_KEYS.lastProof]: null })?.lastProof).toBeNull()
    // Proof 0 is distinct from "no proof".
    expect(textsToStatus({ [TEXT_KEYS.status]: 'flagged', [TEXT_KEYS.lastProof]: '0' })?.lastProof).toBe(0)
  })

  test('a clean record round-trips lastProof as null', () => {
    expect(textsToStatus(recordToTexts(cleanRecord, null))).toEqual({
      status: 'clean',
      clean: 12,
      shortfalls: 0,
      worstGapBps: 0,
      lastProof: null,
    })
  })
})
