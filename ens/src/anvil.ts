import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { createPublicClient, http } from 'viem'
import { LOCAL_RPC, SEPOLIA_RPC } from './config'

export interface AnvilHandle {
  /** true when this process started anvil and must stop it. */
  owned: boolean
  rpcUrl: string
  proc?: ChildProcess
  stop(): Promise<void>
}

function anvilBinary(): string {
  if (process.env.ANVIL_BIN) return process.env.ANVIL_BIN
  const foundry = `${homedir()}/.foundry/bin/anvil`
  return existsSync(foundry) ? foundry : 'anvil'
}

async function reachable(rpcUrl: string): Promise<boolean> {
  try {
    const client = createPublicClient({ transport: http(rpcUrl, { timeout: 1500, retryCount: 0 }) })
    const id = await client.getChainId()
    return id === 11155111
  } catch {
    return false
  }
}

/**
 * Reuse an anvil already listening on `rpcUrl`, otherwise start a throwaway
 * Sepolia fork. The returned handle stops only the process it started.
 *
 * Used by `bun test`; `run-spike.sh` manages anvil for the spike itself.
 */
export async function ensureAnvil(
  opts: { rpcUrl?: string; forkUrl?: string; port?: number; forkBlockNumber?: number | bigint } = {},
): Promise<AnvilHandle> {
  const rpcUrl = opts.rpcUrl ?? LOCAL_RPC
  const port = opts.port ?? Number(new URL(rpcUrl).port || 8548)
  if (await reachable(rpcUrl)) {
    return { owned: false, rpcUrl, stop: async () => {} }
  }

  const forkUrl = opts.forkUrl ?? SEPOLIA_RPC
  const args = ['--fork-url', forkUrl, '--port', String(port), '--chain-id', '11155111']
  if (opts.forkBlockNumber !== undefined) args.push('--fork-block-number', String(opts.forkBlockNumber))
  const proc = spawn(anvilBinary(), args, { stdio: ['ignore', 'ignore', 'pipe'], detached: false })
  let stderr = ''
  proc.stderr?.on('data', (d) => {
    stderr += String(d)
  })

  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`anvil exited (${proc.exitCode}): ${stderr.slice(-800)}`)
    }
    if (await reachable(rpcUrl)) {
      const handle: AnvilHandle = {
        owned: true,
        rpcUrl,
        proc,
        stop: async () => {
          if (proc.exitCode === null) proc.kill('SIGTERM')
          await new Promise((r) => setTimeout(r, 200))
          if (proc.exitCode === null) proc.kill('SIGKILL')
        },
      }
      return handle
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  proc.kill('SIGKILL')
  throw new Error(`anvil did not become reachable on ${rpcUrl}: ${stderr.slice(-800)}`)
}
