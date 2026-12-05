import { createPublicClient, createWalletClient, http, type Address, type Chain } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { sepolia } from 'viem/chains'
import { ENS_SEPOLIA, RPC_URL } from './config'

export type EnsClient = ReturnType<typeof createEnsPublicClient>
export type EnsWallet = ReturnType<typeof createEnsWalletClient>

/** Sepolia chain object pointed at whichever RPC we are using (anvil fork included). */
export function ensChain(rpcUrl: string = RPC_URL): Chain {
  return {
    ...sepolia,
    id: ENS_SEPOLIA.chainId,
    rpcUrls: { default: { http: [rpcUrl] } },
  }
}

export function createEnsPublicClient(rpcUrl: string = RPC_URL) {
  return createPublicClient({ chain: ensChain(rpcUrl), transport: http(rpcUrl) })
}

export function createEnsWalletClient(privateKey: `0x${string}`, rpcUrl: string = RPC_URL) {
  const account = privateKeyToAccount(privateKey)
  const client = createWalletClient({ account, chain: ensChain(rpcUrl), transport: http(rpcUrl) })
  return { client, account }
}

/** Raw JSON-RPC call, used for anvil_* helpers on a fork. */
export function rpc(client: EnsClient, method: string, params: unknown[] = []): Promise<unknown> {
  return client.request({ method, params } as never)
}

export async function expectContract(client: EnsClient, address: Address, label: string) {
  const code = await client.getCode({ address })
  if (!code || code === '0x') throw new Error(`${label} has no code at ${address}`)
}
