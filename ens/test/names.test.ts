import { describe, expect, test } from 'bun:test'
import { ENS_SEPOLIA, ROLE, ALL_ROLES } from '../src/config'
import { getAddress } from 'viem'
import { dnsEncode, hookLabel, hookName } from '../src/names'

describe('config addresses', () => {
  test('every ENSv2 address is EIP-55 checksummed', () => {
    for (const [name, addr] of Object.entries(ENS_SEPOLIA)) {
      if (typeof addr !== 'string' || !addr.startsWith('0x')) continue
      expect({ name, checksummed: getAddress(addr) === addr }).toEqual({ name, checksummed: true })
    }
  })

  test('role bits match the ENSv2 permissioned resolver', () => {
    expect(ROLE.SET_TEXT).toBe(1n << 4n)
    expect(ROLE.SET_ADDRESS).toBe(1n << 0n)
    expect(ROLE.LINK).toBe(1n << 28n)
    expect(ROLE.UPGRADE).toBe(1n << 124n)
    // ALL_ROLES sets every regular and admin nybble.
    expect(ALL_ROLES).toBe(0x1111111111111111111111111111111111111111111111111111111111111111n)
  })
})

describe('dnsEncode', () => {
  test('encodes labels as length-prefixed bytes with a terminator', () => {
    expect(dnsEncode('eth')).toBe('0x0365746800')
    expect(dnsEncode('hookwatch.eth')).toBe(
      '0x09686f6f6b77617463680365746800',
    )
  })
})

describe('hook names', () => {
  test('label is lowercase and 0x-less', () => {
    expect(hookLabel('0xAbCd00000000000000000000000000000000Ef12')).toBe(
      'abcd00000000000000000000000000000000ef12',
    )
  })

  test('name is <hook>.hooks.hookwatch.eth', () => {
    expect(hookName('0xAbCd00000000000000000000000000000000Ef12')).toBe(
      'abcd00000000000000000000000000000000ef12.hooks.hookwatch.eth',
    )
  })

  test('rejects a non-address hook', () => {
    expect(() => hookLabel('0x1234')).toThrow()
    expect(() => hookName('not-an-address')).toThrow()
  })
})
