import { normalize, packetToBytes } from 'viem/ens'
import { toHex, type Hex } from 'viem'
import { HOOKS_NAMESPACE, hookLabel as labelOf } from './config'

/** DNS-encode an ENS name for the ENSv2 PermissionedResolver setters. */
export function dnsEncode(name: string): Hex {
  return toHex(packetToBytes(normalize(name)))
}

/** Lowercase, 0x-less hook address used as the ENS label. */
export const hookLabel = labelOf

/** `<hook>.hooks.hookwatch.eth` for a hook address. */
export function hookName(hook: string, namespace: string = HOOKS_NAMESPACE): string {
  return `${hookLabel(hook)}.${normalize(namespace)}`
}

/** True if `name` is a hook subname under the configured namespace. */
export function isHookName(name: string, namespace: string = HOOKS_NAMESPACE): boolean {
  const normalized = normalize(name)
  const ns = normalize(namespace)
  if (!normalized.endsWith(`.${ns}`)) return false
  return /^[0-9a-f]{40}\./.test(normalized)
}

/** Recover the hook address from `<hook>.hooks.hookwatch.eth`, or null. */
export function hookFromName(name: string, namespace: string = HOOKS_NAMESPACE): string | null {
  if (!isHookName(name, namespace)) return null
  const label = normalize(name).slice(0, 40)
  return `0x${label}`
}

export function parseCount(value: string | null | undefined): number {
  if (!value) return 0
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}
