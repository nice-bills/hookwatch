/**
 * Live (Sepolia) refresh of the root name's records only: router, chain, pools,
 * url, description, ENSIP-26 agent-context and agent-endpoint (the MCP server).
 * Writes only keys that changed, in one multicall.
 *
 *   RPC_URL=https://ethereum-sepolia-rpc.publicnode.com \
 *   HOOKWATCH_KEY_FILE=/secure/path/sepolia.key bun src/rootLive.ts
 */
import { LIVE_DEPLOYMENTS_FILE, RECORD_KEYS } from './config'
import { createEnsPublicClient, createEnsWalletClient } from './client'
import { readText, setRecordsIfChanged, type TxContext } from './ensv2'
import { readPrivateKeyFile } from './live'
import { assertResolverChain, loadResolverDeployment } from './liveResolver'
import { rootRecords } from './seats'

const rpcUrl = process.env.RPC_URL
const keyFile = process.env.HOOKWATCH_KEY_FILE
if (!rpcUrl || !keyFile) throw new Error('RPC_URL and HOOKWATCH_KEY_FILE are required')

const client = createEnsPublicClient(rpcUrl)
assertResolverChain(await client.getChainId())
const deployment = loadResolverDeployment(LIVE_DEPLOYMENTS_FILE, { envOverrides: false })
const raw = JSON.parse(await Bun.file(LIVE_DEPLOYMENTS_FILE).text()) as { resolver: `0x${string}` }
const wallet = createEnsWalletClient(readPrivateKeyFile(keyFile), rpcUrl)
const ctx: TxContext = { client, wallet }

const records = rootRecords({
  rootName: deployment.rootName,
  hooksNamespace: `hooks.${deployment.rootName}`,
  hookwatch: deployment.hookwatch,
})
const hash = await setRecordsIfChanged(ctx, raw.resolver, deployment.rootName, records)
console.log(`[root] ${hash ? `updated https://sepolia.etherscan.io/tx/${hash}` : 'unchanged'}`)
for (const key of ['agent-endpoint', 'url']) {
  console.log(`[root] ${key} = ${await readText(client, deployment.rootName, key)}`)
}
console.log(`[root] ${RECORD_KEYS.pools} = ${await readText(client, deployment.rootName, RECORD_KEYS.pools)}`)
