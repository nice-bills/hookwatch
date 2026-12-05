import { describe, expect, test } from 'bun:test'
import { TEXT_KEYS, recordToTexts, textsToStatus, isFlaggedRecord } from '../src/records'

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
