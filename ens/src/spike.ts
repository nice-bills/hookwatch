/**
 * SPIKE (lane ens, step 1)
 *
 * On a local anvil fork of Ethereum Sepolia:
 *   1. fund anvil key 0 (anvil_setBalance) and mint test USDC,
 *   2. deploy a per-account ENSv2 PermissionedResolver proxy via the VerifiableFactory,
 *   3. register a .eth name through the ENSv2 ETHRegistrar (commit / wait / reveal),
 *   4. set one text record on the resolver with the DNS-encoded name,
 *   5. read it back with viem `getEnsText` through the Universal Resolver proxy.
 *
 * Run (starts and stops a throwaway fork):
 *   ./run-spike.sh
 * or against an anvil you already started on port 8548:
 *   cd ens && bun src/spike.ts
 */
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  keccak256,
  parseEther,
  stringToHex,
  toHex,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { sepolia } from 'viem/chains'
import { getEnsText, normalize } from 'viem/ens'

import { ALL_ROLES, ENS_SEPOLIA, HOOKS_NAMESPACE, ROOT_NAME, SPIKE_LABEL, YEAR } from './config'
import {
  erc20Abi,
  ethRegistrarAbi,
  permissionedResolverAbi,
  universalResolverAbi,
  verifiableFactoryAbi,
} from './abis'
import { dnsEncode } from './names'

const RPC = process.env.ANVIL_RPC ?? 'http://127.0.0.1:8548'
const ANVIL_KEY_0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const
const TEXT_KEY = 'hookwatch.status'
const TEXT_VALUE = 'clean'

const account = privateKeyToAccount(ANVIL_KEY_0)
const chain = { ...sepolia, rpcUrls: { default: { http: [RPC] } } }
const publicClient = createPublicClient({ chain, transport: http(RPC) })
const wallet = createWalletClient({ account, chain, transport: http(RPC) })

const say = (msg: string) => console.log(msg)

async function rpc(method: string, params: unknown[] = []) {
  return publicClient.request({ method, params } as never)
}

async function main() {
  say(`[spike] rpc ${RPC}`)
  const chainId = await publicClient.getChainId().catch(() => 0)
  if (chainId !== ENS_SEPOLIA.chainId) {
    throw new Error(`no Sepolia fork on ${RPC} (chain id ${chainId}); run ./run-spike.sh or start anvil on port 8548`)
  }
  say(`[spike] account ${account.address}`)

  // 0. Anvil is a fork: give key 0 gas money and test USDC.
  await rpc('anvil_setBalance', [account.address, toHex(parseEther('100'))])
  // Sepolia key 0 carries an EIP-7702 delegation; ERC1155 mints to a delegated
  // EOA are treated as contract receivers. Clear it on the fork.
  const code = await publicClient.getCode({ address: account.address })
  if (code && code !== '0x') await rpc('anvil_setCode', [account.address, '0x'])
  const usdcBalance = await publicClient.readContract({
    address: ENS_SEPOLIA.mockUSDC,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [account.address],
  })
  if (usdcBalance < 100_000_000n) {
    const hash = await wallet.writeContract({
      address: ENS_SEPOLIA.mockUSDC,
      abi: erc20Abi,
      functionName: 'mint',
      args: [account.address, 1_000_000_000n], // 1,000 test USDC
    })
    await publicClient.waitForTransactionReceipt({ hash })
  }
  say(`[spike] test USDC ready`)

  // 1. Deploy a PermissionedResolver proxy owned by us.
  const resolverSalt = BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }],
        [keccak256(stringToHex('OwnedResolver')), account.address, 0n],
      ),
    ),
  )
  const resolverInitData = encodeFunctionData({
    abi: permissionedResolverAbi,
    functionName: 'initialize',
    args: [[{ account: account.address, roleBitmap: ALL_ROLES }], []],
  })
  const deployHash = await wallet.writeContract({
    address: ENS_SEPOLIA.verifiableFactory,
    abi: verifiableFactoryAbi,
    functionName: 'deployProxy',
    args: [ENS_SEPOLIA.permissionedResolverImpl, resolverSalt, resolverInitData],
  })
  const deployReceipt = await publicClient.waitForTransactionReceipt({ hash: deployHash })
  if (deployReceipt.status !== 'success') throw new Error('resolver deploy reverted')

  let resolverAddress: Address | undefined
  for (const log of deployReceipt.logs) {
    try {
      const event = decodeEventLog({ abi: verifiableFactoryAbi, data: log.data, topics: log.topics })
      if (event.eventName === 'ProxyDeployed') resolverAddress = event.args.proxyAddress
    } catch {}
  }
  if (!resolverAddress) throw new Error('ProxyDeployed event not found')
  say(`[spike] resolver proxy ${resolverAddress}`)

  // 2. Commit / reveal registration of <label>.eth through the ENSv2 ETHRegistrar.
  //    A fresh fork has `hookwatch` free; a reused fork may not, so fall back.
  let label = SPIKE_LABEL
  let available = await publicClient.readContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'isAvailable',
    args: [label],
  })
  if (!available) {
    label = `${SPIKE_LABEL}-${Math.floor(Date.now() / 1000).toString(36)}`
    available = await publicClient.readContract({
      address: ENS_SEPOLIA.ethRegistrar,
      abi: ethRegistrarAbi,
      functionName: 'isAvailable',
      args: [label],
    })
    say(`[spike] ${SPIKE_LABEL}.eth taken on this fork; using ${label}.eth`)
  }
  say(`[spike] ${label}.eth available: ${available}`)
  if (!available) throw new Error(`${label}.eth is not available on this fork`)

  const secret = keccak256(stringToHex(crypto.randomUUID()))
  const referrer = `0x${'00'.repeat(32)}` as Hex
  const zero = '0x0000000000000000000000000000000000000000' as Address

  const commitment = await publicClient.readContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'makeCommitment',
    args: [label, account.address, secret, zero, resolverAddress, YEAR, referrer],
  })
  const commitHash = await wallet.writeContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'commit',
    args: [commitment],
  })
  await publicClient.waitForTransactionReceipt({ hash: commitHash })

  const minAge = await publicClient.readContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'MIN_COMMITMENT_AGE',
  })
  say(`[spike] committed, advancing ${minAge + 1n}s (anvil evm_increaseTime)`)
  await rpc('evm_increaseTime', [Number(minAge) + 1])
  await rpc('evm_mine', [])

  const [base, premium] = await publicClient.readContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'getRegisterPrice',
    args: [label, YEAR, ENS_SEPOLIA.mockUSDC],
  })
  const price = base + premium
  say(`[spike] price ${price} (USDC 6dp)`)
  const approveHash = await wallet.writeContract({
    address: ENS_SEPOLIA.mockUSDC,
    abi: erc20Abi,
    functionName: 'approve',
    args: [ENS_SEPOLIA.ethRegistrar, price],
  })
  await publicClient.waitForTransactionReceipt({ hash: approveHash })

  const registerHash = await wallet.writeContract({
    address: ENS_SEPOLIA.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: 'register',
    args: [label, account.address, secret, zero, resolverAddress, YEAR, ENS_SEPOLIA.mockUSDC, referrer],
  })
  const registerReceipt = await publicClient.waitForTransactionReceipt({ hash: registerHash })
  if (registerReceipt.status !== 'success') throw new Error('register reverted')
  say(`[spike] registered ${label}.eth`)

  // 3. Set one text record on the configured resolver (DNS-encoded name).
  const name = normalize(`${label}.eth`)
  const setHash = await wallet.writeContract({
    address: resolverAddress,
    abi: permissionedResolverAbi,
    functionName: 'setText',
    args: [dnsEncode(name), TEXT_KEY, TEXT_VALUE],
  })
  const setReceipt = await publicClient.waitForTransactionReceipt({ hash: setHash })
  if (setReceipt.status !== 'success') throw new Error('setText reverted')
  say(`[spike] setText(${TEXT_KEY}=${TEXT_VALUE})`)

  // 4. Resolve through the Universal Resolver.
  const [foundResolver, node, offset] = await publicClient.readContract({
    address: ENS_SEPOLIA.universalResolver,
    abi: universalResolverAbi,
    functionName: 'findResolver',
    args: [dnsEncode(name)],
  })
  say(`[spike] universal resolver found ${foundResolver} node=${node} offset=${offset}`)

  const value = await getEnsText(publicClient, {
    name,
    key: TEXT_KEY,
    universalResolverAddress: ENS_SEPOLIA.universalResolver,
  })
  say(`[spike] getEnsText(${name}, ${TEXT_KEY}) = ${JSON.stringify(value)}`)

  if (value !== TEXT_VALUE) {
    throw new Error(`text record mismatch: expected ${TEXT_VALUE}, got ${value}`)
  }

  say('')
  say('[spike] SUCCESS')
  say(
    JSON.stringify(
      {
        name,
        resolved: { [TEXT_KEY]: value },
        resolver: resolverAddress,
        registrar: ENS_SEPOLIA.ethRegistrar,
        universalResolver: ENS_SEPOLIA.universalResolver,
        hookNamespace: HOOKS_NAMESPACE,
        deploymentRoot: ROOT_NAME,
      },
      null,
      2,
    ),
  )
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error('[spike] FAILED')
    console.error(err)
    process.exit(1)
  },
)
