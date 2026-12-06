/**
 * The governed account's rulebook, as data, plus the pure planner that turns "what the account
 * should look like" into the two batches Bloxchain applies:
 *
 * 1. a **guard config** batch registers the function schemas and whitelists targets;
 * 2. a **role config** batch creates the agent role, adds the wallet and grants actions.
 *
 * Both planners only read a snapshot and return actions. Reading the chain is `account.ts`,
 * sending is the script. That split is what lets the tests run offline and `--dry-run` print
 * the real calls without touching a key.
 */
import {
  EngineBlox,
  GuardConfigActionType,
  GUARD_CONTROLLER_FUNCTION_SELECTORS,
  RoleConfigActionType,
  TxAction,
  encodeAddFunctionToRole,
  encodeAddTargetToWhitelist,
  encodeAddWallet,
  encodeCreateRole,
  encodeRegisterFunction,
  encodeRemoveFunctionFromRole,
  type GuardConfigAction,
  type RoleConfigAction,
} from "@bloxchain/sdk";
import type { Address, Hex, PublicClient } from "viem";
import { OPERATION_NAMES, AGENT_ROLE_NAME, type Config } from "./config.js";

export { EngineBlox, GuardConfigActionType, RoleConfigActionType, TxAction, GUARD_CONTROLLER_FUNCTION_SELECTORS };

/** One bit per `TxAction`, which is how every permission is stored on chain. */
export function bitmap(actions: readonly TxAction[]): number {
  return actions.reduce<number>((acc, action) => acc | (1 << action), 0);
}

export function hasActions(granted: number, needed: readonly TxAction[]): boolean {
  return (granted & bitmap(needed)) === bitmap(needed);
}

/** Signature -> selector, kept beside the signature so a rename cannot silently break a grant. */
export type FunctionSpec = {
  kind: "swapRoutine" | "swapReviewed" | "approve";
  signature: string;
  selector: Hex;
  operationName: string;
  actions: TxAction[];
  label: string;
};

export type TargetSpec = {
  selector: Hex;
  target: Address;
  label: string;
};

export type RoleKind = "runtime" | "protected";

export type GrantSpec = {
  role: Hex;
  roleName: string;
  roleKind: RoleKind;
  selector: Hex;
  actions: TxAction[];
  handlerForSelectors: Hex[];
  label: string;
};

export type WiringSpec = {
  functions: FunctionSpec[];
  targets: TargetSpec[];
  roles: { hash: Hex; name: string; kind: RoleKind; wallets: Address[] }[];
  grants: GrantSpec[];
};

/** The account as it is now. Missing = null / empty, not an exception. */
export type FunctionSchemaView = {
  functionSelector: Hex;
  supportedActionsBitmap: number;
  handlerForSelectors: readonly Hex[];
  isGrantRevocable: boolean;
};

export type PermissionView = {
  functionSelector: Hex;
  grantedActionsBitmap: number;
  handlerForSelectors: readonly Hex[];
};

export type RoleView = {
  exists: boolean;
  wallets: Address[];
  permissions: PermissionView[];
};

export type WiringSnapshot = {
  schemas: Record<string, FunctionSchemaView | null>;
  whitelists: Record<string, Address[]>;
  roles: Record<string, RoleView>;
  /** Reads that failed, so a planner never silently treats "unreadable" as "absent". */
  errors: string[];
};

export function emptySnapshot(): WiringSnapshot {
  return { schemas: {}, whitelists: {}, roles: {}, errors: [] };
}

const OWNER_ROLE = EngineBlox.OWNER_ROLE;
const BROADCASTER_ROLE = EngineBlox.BROADCASTER_ROLE;
const REQUEST_AND_APPROVE = GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR;
const EXECUTE_WITH_TIMELOCK = GUARD_CONTROLLER_FUNCTION_SELECTORS.EXECUTE_WITH_TIMELOCK_SELECTOR;

/**
 * The whole rulebook. Read it top to bottom and it is the security story:
 *
 * - the agent may *sign* a routine swap (broadcaster executes), so it never holds funds;
 * - the agent may only *request* a reviewed swap, which is held for the timelock;
 * - the owner keeps approve/cancel (direct and meta) on the reviewed selector;
 * - the broadcaster only ever *executes* signed meta-transactions.
 *
 * Two grants deserve a note because `_validateExecutionAndHandlerPermissions` checks both the
 * execution *and* the handler selector on every path: the agent's routine signature also needs
 * `SIGN_META_REQUEST_AND_APPROVE` on `requestAndApproveExecution`, and its held request needs
 * `EXECUTE_TIME_DELAY_REQUEST` on `executeWithTimeLock`. Without the second halves the request
 * reverts `NoPermission(agent)` no matter how correct the execution-selector grant is.
 */
export function desiredWiring(cfg: Config, actors: { agent: Address }): WiringSpec {
  const swapRoutine: FunctionSpec = {
    kind: "swapRoutine",
    signature: "swapRoutine((address,address,uint24,int24,address),bool,uint128,uint256)",
    selector: cfg.selectors.swapRoutine,
    operationName: OPERATION_NAMES.swapRoutine,
    actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE, TxAction.EXECUTE_META_REQUEST_AND_APPROVE],
    label: "swapRoutine (agent signs, broadcaster executes)",
  };
  const swapReviewed: FunctionSpec = {
    kind: "swapReviewed",
    signature: "swapReviewed((address,address,uint24,int24,address),bool,uint128,uint256)",
    selector: cfg.selectors.swapReviewed,
    operationName: OPERATION_NAMES.swapReviewed,
    actions: [
      TxAction.EXECUTE_TIME_DELAY_REQUEST,
      TxAction.EXECUTE_TIME_DELAY_APPROVE,
      TxAction.EXECUTE_TIME_DELAY_CANCEL,
      TxAction.SIGN_META_APPROVE,
      TxAction.SIGN_META_CANCEL,
      TxAction.EXECUTE_META_APPROVE,
      TxAction.EXECUTE_META_CANCEL,
    ],
    label: "swapReviewed (held for the 1-day timelock)",
  };
  const approve: FunctionSpec = {
    kind: "approve",
    signature: "approve(address,uint256)",
    selector: cfg.selectors.approve,
    operationName: OPERATION_NAMES.approve,
    actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE, TxAction.EXECUTE_META_REQUEST_AND_APPROVE],
    label: "approve(address,uint256) on the two tokens",
  };

  const roles: WiringSpec["roles"] = [
    { hash: cfg.agentRole, name: AGENT_ROLE_NAME, kind: "runtime", wallets: [actors.agent] },
    { hash: OWNER_ROLE, name: "OWNER_ROLE", kind: "protected", wallets: [] },
    { hash: BROADCASTER_ROLE, name: "BROADCASTER_ROLE", kind: "protected", wallets: [] },
  ];

  const grants: GrantSpec[] = [
    // ---- the agent: sign routine, request reviewed ----
    {
      role: cfg.agentRole,
      roleName: AGENT_ROLE_NAME,
      roleKind: "runtime",
      selector: swapRoutine.selector,
      actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE],
      handlerForSelectors: [swapRoutine.selector],
      label: "agent may sign a routine swap",
    },
    {
      role: cfg.agentRole,
      roleName: AGENT_ROLE_NAME,
      roleKind: "runtime",
      selector: REQUEST_AND_APPROVE,
      actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE],
      handlerForSelectors: [REQUEST_AND_APPROVE],
      label: "agent may sign through requestAndApproveExecution (handler half)",
    },
    {
      role: cfg.agentRole,
      roleName: AGENT_ROLE_NAME,
      roleKind: "runtime",
      selector: swapReviewed.selector,
      actions: [TxAction.EXECUTE_TIME_DELAY_REQUEST],
      handlerForSelectors: [swapReviewed.selector],
      label: "agent may request a reviewed swap (held)",
    },
    {
      role: cfg.agentRole,
      roleName: AGENT_ROLE_NAME,
      roleKind: "runtime",
      selector: EXECUTE_WITH_TIMELOCK,
      actions: [TxAction.EXECUTE_TIME_DELAY_REQUEST],
      handlerForSelectors: [EXECUTE_WITH_TIMELOCK],
      label: "agent may request through executeWithTimeLock (handler half)",
    },

    // ---- the owner: approve and cancel, before or after the delay ----
    {
      role: OWNER_ROLE,
      roleName: "OWNER_ROLE",
      roleKind: "protected",
      selector: swapReviewed.selector,
      actions: [
        TxAction.SIGN_META_APPROVE,
        TxAction.SIGN_META_CANCEL,
        TxAction.EXECUTE_TIME_DELAY_APPROVE,
        TxAction.EXECUTE_TIME_DELAY_CANCEL,
      ],
      handlerForSelectors: [swapReviewed.selector],
      label: "owner may approve or cancel a held swap (direct and before the delay via meta)",
    },
    {
      role: OWNER_ROLE,
      roleName: "OWNER_ROLE",
      roleKind: "protected",
      selector: approve.selector,
      actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE],
      handlerForSelectors: [approve.selector],
      label: "owner may sign the token allowance to the policy",
    },

    // ---- the broadcaster: execute what the other two signed ----
    {
      role: BROADCASTER_ROLE,
      roleName: "BROADCASTER_ROLE",
      roleKind: "protected",
      selector: swapRoutine.selector,
      actions: [TxAction.EXECUTE_META_REQUEST_AND_APPROVE],
      handlerForSelectors: [swapRoutine.selector],
      label: "broadcaster may submit the agent's routine swap",
    },
    {
      role: BROADCASTER_ROLE,
      roleName: "BROADCASTER_ROLE",
      roleKind: "protected",
      selector: swapReviewed.selector,
      actions: [TxAction.EXECUTE_META_APPROVE, TxAction.EXECUTE_META_CANCEL],
      handlerForSelectors: [swapReviewed.selector],
      label: "broadcaster may submit the owner's approve or cancel",
    },
    {
      role: BROADCASTER_ROLE,
      roleName: "BROADCASTER_ROLE",
      roleKind: "protected",
      selector: approve.selector,
      actions: [TxAction.EXECUTE_META_REQUEST_AND_APPROVE],
      handlerForSelectors: [approve.selector],
      label: "broadcaster may submit the owner's allowance",
    },
  ];

  return {
    functions: [swapRoutine, swapReviewed, approve],
    targets: [
      { selector: swapRoutine.selector, target: cfg.policy, label: "policy <- swapRoutine" },
      { selector: swapReviewed.selector, target: cfg.policy, label: "policy <- swapReviewed" },
      { selector: approve.selector, target: cfg.tokens.hwETH, label: "hwETH <- approve" },
      { selector: approve.selector, target: cfg.tokens.hwUSD, label: "hwUSD <- approve" },
    ],
    roles,
    grants,
  };
}

export type PlannedAction<T> = { action: T; description: string; kind: string };

/** Encoders, injected so the planner stays pure. In production these are the SDK's. */
export type Encoders = {
  registerFunction(signature: string, operationName: string, actions: TxAction[]): Hex;
  addTarget(selector: Hex, target: Address): Hex;
  createRole(name: string, maxWallets: bigint): Hex;
  addWallet(role: Hex, wallet: Address): Hex;
  addFunctionToRole(role: Hex, selector: Hex, actions: TxAction[], handlers: Hex[]): Hex;
  removeFunctionFromRole(role: Hex, selector: Hex): Hex;
};

/**
 * The SDK encoders. `client` and the definition-library addresses are passed because the SDK's
 * signatures take them; the encoders themselves are `abi.encode`, so nothing is called.
 */
export function sdkEncoders(
  client: PublicClient,
  definitions: { guardController: Address; runtimeRBAC: Address },
): Encoders {
  return {
    registerFunction: (signature, operationName, actions) =>
      encodeRegisterFunction(client, definitions.guardController, signature, operationName, actions),
    addTarget: (selector, target) => encodeAddTargetToWhitelist(client, definitions.guardController, selector, target),
    createRole: (name, maxWallets) => encodeCreateRole(client, definitions.runtimeRBAC, name, maxWallets),
    addWallet: (role, wallet) => encodeAddWallet(client, definitions.runtimeRBAC, role, wallet),
    addFunctionToRole: (role, selector, actions, handlers) =>
      encodeAddFunctionToRole(client, definitions.runtimeRBAC, role, {
        functionSelector: selector,
        grantedActionsBitmap: bitmap(actions),
        handlerForSelectors: handlers,
      }),
    removeFunctionFromRole: (role, selector) =>
      encodeRemoveFunctionFromRole(client, definitions.runtimeRBAC, role, selector),
  };
}

/**
 * Guard config batch: register every missing schema, whitelist every missing target.
 *
 * On chain, re-registering is `ResourceAlreadyExists` and re-adding a target is an item error,
 * so both are filtered against the snapshot rather than replayed.
 */
export function planGuardActions(
  snapshot: WiringSnapshot,
  spec: WiringSpec,
  encoders: Encoders,
): { actions: PlannedAction<GuardConfigAction>[]; warnings: string[] } {
  const actions: PlannedAction<GuardConfigAction>[] = [];
  const warnings: string[] = [];

  for (const fn of spec.functions) {
    const existing = snapshot.schemas[fn.selector] ?? null;
    if (existing === null) {
      actions.push({
        action: { actionType: GuardConfigActionType.REGISTER_FUNCTION, data: encoders.registerFunction(fn.signature, fn.operationName, fn.actions) },
        description: `register ${fn.signature} as ${fn.operationName}`,
        kind: "REGISTER_FUNCTION",
      });
      continue;
    }
    const missing = bitmap(fn.actions) & ~existing.supportedActionsBitmap;
    if (missing !== 0) {
      warnings.push(
        `${fn.signature} is already registered without action bitmap ${missing.toString(2)}; ` +
          `a registered schema cannot gain actions (unregister + register, which drops every grant). Left as is.`,
      );
    }
  }

  for (const target of spec.targets) {
    const listed = snapshot.whitelists[target.selector] ?? [];
    if (listed.some((entry) => entry.toLowerCase() === target.target.toLowerCase())) continue;
    actions.push({
      action: { actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST, data: encoders.addTarget(target.selector, target.target) },
      description: `whitelist ${target.label}`,
      kind: "ADD_TARGET_TO_WHITELIST",
    });
  }

  return { actions, warnings };
}

/**
 * Role config batch: create the agent role if needed, add its wallet, and grant each missing or
 * incomplete permission row. A changed row is REMOVE + ADD in the same batch, which is the only
 * way Bloxchain updates a grant (`addFunctionToRole` reverts `ResourceAlreadyExists`).
 */
export function planRoleActions(
  snapshot: WiringSnapshot,
  spec: WiringSpec,
  encoders: Encoders,
  maxWallets = 2n,
): { actions: PlannedAction<RoleConfigAction>[]; warnings: string[] } {
  const actions: PlannedAction<RoleConfigAction>[] = [];
  const warnings: string[] = [];

  for (const role of spec.roles) {
    if (role.kind !== "runtime") continue;
    const view = snapshot.roles[role.hash] ?? { exists: false, wallets: [], permissions: [] };
    if (!view.exists) {
      actions.push({
        action: { actionType: RoleConfigActionType.CREATE_ROLE, data: encoders.createRole(role.name, maxWallets) },
        description: `create role ${role.name} (max ${maxWallets} wallet${maxWallets === 1n ? "" : "s"})`,
        kind: "CREATE_ROLE",
      });
    }
    for (const wallet of role.wallets) {
      const already = view.wallets.some((entry) => entry.toLowerCase() === wallet.toLowerCase());
      if (already) continue;
      actions.push({
        action: { actionType: RoleConfigActionType.ADD_WALLET, data: encoders.addWallet(role.hash, wallet) },
        description: `add ${wallet} to ${role.name}`,
        kind: "ADD_WALLET",
      });
    }
  }

  for (const grant of spec.grants) {
    const view = snapshot.roles[grant.role] ?? { exists: false, wallets: [], permissions: [] };
    const existing = view.permissions.find(
      (row) => row.functionSelector.toLowerCase() === grant.selector.toLowerCase(),
    );
    if (existing && hasActions(existing.grantedActionsBitmap, grant.actions)) continue;

    if (existing) {
      const schema = snapshot.schemas[grant.selector];
      if (schema && schema.isGrantRevocable === false) {
        warnings.push(
          `${grant.roleName} already holds a different grant on ${grant.label}, and that schema is not revocable; ` +
            `left as is.`,
        );
        continue;
      }
      actions.push({
        action: { actionType: RoleConfigActionType.REMOVE_FUNCTION_FROM_ROLE, data: encoders.removeFunctionFromRole(grant.role, grant.selector) },
        description: `remove existing grant ${grant.label} (to re-add it with the right actions)`,
        kind: "REMOVE_FUNCTION_FROM_ROLE",
      });
    }

    actions.push({
      action: {
        actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
        data: encoders.addFunctionToRole(grant.role, grant.selector, grant.actions, grant.handlerForSelectors),
      },
      description: `grant ${grant.roleName}: ${grant.label}`,
      kind: "ADD_FUNCTION_TO_ROLE",
    });
  }

  return { actions, warnings };
}
