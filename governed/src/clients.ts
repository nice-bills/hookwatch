/**
 * viem clients, Bloxchain wrappers and the reads that produce a {@link WiringSnapshot}.
 *
 * Reads on a Blox are permissioned (`_validateAnyRole`), so every reader is built with a wallet
 * client whose account holds a role. Passing `undefined` sends `from = 0x0` and every view
 * reverts `NoPermission(0x0)` — a failure that looks like "not configured".
 */
import {
  BasicFactory,
  GuardController,
  RuntimeRBAC,
  SecureOwnable,
  basicFactorySendGasLimit,
  getOfficialBasicMint,
  resolveOfficialNetwork,
  assertNetworkIsOfficial,
  explainError,
  type OfficialAddressesFile,
  type ResolvedOfficialNetwork,
} from "@bloxchain/sdk";
import { createPublicClient, createWalletClient, getAddress, http, type Address, type Chain, type Hex, type PublicClient, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import official from "@bloxchain/contracts/official-deployed-addresses.json" with { type: "json" };
import type { Config } from "./config.js";
import type { FunctionSchemaView, PermissionView, RoleView, WiringSnapshot, WiringSpec } from "./wiring.js";

export type Clients = {
  publicClient: PublicClient;
  chain: Chain;
  network: ResolvedOfficialNetwork;
};

export function createClients(cfg: Config): Clients {
  const publicClient = createPublicClient({ chain: cfg.chain, transport: http(cfg.rpcUrl) });
  const network = resolveOfficialNetwork(official as unknown as OfficialAddressesFile, cfg.chainId);
  assertNetworkIsOfficial(network);
  return { publicClient, chain: cfg.chain, network };
}

export function walletFor(privateKey: Hex, cfg: Config): WalletClient {
  return createWalletClient({ account: privateKeyToAccount(privateKey), chain: cfg.chain, transport: http(cfg.rpcUrl) });
}

/** The three wrappers all point at the same clone; each exposes one component's surface. */
export function wrappers(publicClient: PublicClient, wallet: WalletClient | undefined, account: Address, chain: Chain) {
  return {
    secureOwnable: new SecureOwnable(publicClient, wallet, account, chain),
    runtimeRBAC: new RuntimeRBAC(publicClient, wallet, account, chain),
    guardController: new GuardController(publicClient, wallet, account, chain),
  };
}

export type OfficialMint = {
  factory: Address;
  implementation: Address;
  gasLimit: bigint;
  maxTxGas: bigint | undefined;
};

export function officialMint(clients: Clients): OfficialMint {
  const { factory, implementation } = getOfficialBasicMint(clients.network);
  const row = clients.network.contracts.BasicFactory;
  const maxTxGas = row?.gas?.maxTxGas;
  return {
    factory,
    implementation,
    gasLimit: basicFactorySendGasLimit(clients.network),
    maxTxGas: typeof maxTxGas === "number" ? BigInt(maxTxGas) : undefined,
  };
}

export function factoryFor(clients: Clients, wallet: WalletClient, mint: OfficialMint, chain: Chain): BasicFactory {
  return new BasicFactory(clients.publicClient, wallet, mint.factory, chain, mint.gasLimit);
}

/** The two definition libraries the batch encoders take. They are deployed, not misc. */
export function definitionAddresses(clients: Clients): { guardController: Address; runtimeRBAC: Address } {
  const contracts = clients.network.contracts;
  const guardController = contracts.GuardControllerDefinitions?.address;
  const runtimeRBAC = contracts.RuntimeRBACDefinitions?.address;
  if (!guardController || !runtimeRBAC) {
    throw new Error(`no GuardControllerDefinitions / RuntimeRBACDefinitions declared for ${clients.network.network}`);
  }
  return { guardController: getAddress(guardController), runtimeRBAC: getAddress(runtimeRBAC) };
}

function isNotFound(error: unknown): boolean {
  const explained = explainError(error);
  return explained.errorName === "ResourceNotFound";
}

/** One line per failed read: the planner needs the fact, not the whole viem stack. */
function shortError(error: unknown): string {
  const explained = explainError(error);
  const message = explained.message.replace(/\s+/g, " ").trim();
  return message.length > 160 ? `${message.slice(0, 157)}…` : message;
}

/**
 * Read the account's current wiring. A schema that is not registered is `null`; a read that
 * failed for another reason is recorded in `errors` and treated as absent by the planner, which
 * then sends the action again — `ResourceAlreadyExists` on chain is loud, a skipped grant is not.
 */
export async function readSnapshot(readers: ReturnType<typeof wrappers>, spec: WiringSpec): Promise<WiringSnapshot> {
  const errors: string[] = [];
  const snapshot: WiringSnapshot = { schemas: {}, whitelists: {}, roles: {}, errors };

  for (const fn of spec.functions) {
    try {
      const schema = await readers.guardController.getFunctionSchema(fn.selector);
      snapshot.schemas[fn.selector] = {
        functionSelector: schema.functionSelector,
        supportedActionsBitmap: Number(schema.supportedActionsBitmap),
        handlerForSelectors: schema.handlerForSelectors,
        isGrantRevocable: schema.isGrantRevocable,
      } satisfies FunctionSchemaView;
    } catch (error) {
      snapshot.schemas[fn.selector] = null;
      if (!isNotFound(error)) errors.push(`schema ${fn.signature}: ${shortError(error)}`);
    }
  }

  for (const selector of new Set(spec.targets.map((target) => target.selector))) {
    try {
      snapshot.whitelists[selector] = await readers.guardController.getFunctionWhitelistTargets(selector);
    } catch (error) {
      snapshot.whitelists[selector] = [];
      if (!isNotFound(error)) errors.push(`whitelist ${selector}: ${shortError(error)}`);
    }
  }

  for (const role of spec.roles) {
    const view: RoleView = { exists: false, wallets: [], permissions: [] };
    try {
      await readers.runtimeRBAC.getRole(role.hash);
      view.exists = true;
    } catch (error) {
      if (!isNotFound(error)) errors.push(`role ${role.name}: ${shortError(error)}`);
    }
    if (view.exists) {
      try {
        view.wallets = await readers.runtimeRBAC.getAuthorizedWallets(role.hash);
      } catch (error) {
        errors.push(`wallets of ${role.name}: ${shortError(error)}`);
      }
      try {
        const permissions = await readers.runtimeRBAC.getActiveRolePermissions(role.hash);
        view.permissions = permissions.map(
          (row) =>
            ({
              functionSelector: row.functionSelector,
              grantedActionsBitmap: Number(row.grantedActionsBitmap),
              handlerForSelectors: row.handlerForSelectors,
            }) satisfies PermissionView,
        );
      } catch (error) {
        errors.push(`permissions of ${role.name}: ${shortError(error)}`);
      }
    }
    snapshot.roles[role.hash] = view;
  }

  return snapshot;
}

/** ERC-20 balance, used by setup and status. */
export async function balanceOf(publicClient: PublicClient, token: Address, owner: Address): Promise<bigint> {
  return publicClient.readContract({
    address: token,
    abi: [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ name: "", type: "uint256" }] }] as const,
    functionName: "balanceOf",
    args: [owner],
  });
}

export async function decimalsOf(publicClient: PublicClient, token: Address): Promise<number> {
  return publicClient.readContract({
    address: token,
    abi: [{ type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint8" }] }] as const,
    functionName: "decimals",
  });
}

/** A read-only account reader that can still answer role-gated views by naming a sender. */
export function readOnlyAccount(publicClient: PublicClient, account: Address, chain: Chain, readAs: Address) {
  const guardController = new GuardController(publicClient, undefined, account, chain, readAs);
  const runtimeRBAC = new RuntimeRBAC(publicClient, undefined, account, chain, readAs);
  return { guardController, runtimeRBAC };
}
