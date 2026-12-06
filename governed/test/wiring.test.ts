import { describe, expect, test } from "bun:test";
import {
  EngineBlox,
  GUARD_CONTROLLER_FUNCTION_SELECTORS,
  GuardConfigActionType,
  RoleConfigActionType,
  TxAction,
} from "@bloxchain/sdk";
import { decodeAbiParameters, type Address, type Hex, type PublicClient } from "viem";
import { loadConfig } from "../src/config.js";
import {
  bitmap,
  desiredWiring,
  emptySnapshot,
  planGuardActions,
  planRoleActions,
  sdkEncoders,
  type FunctionSchemaView,
  type WiringSnapshot,
  type GrantSpec,
} from "../src/wiring.js";

const cfg = loadConfig([], {});
const AGENT: Address = "0xaD13dAD9C54f392629B25A16b68C784970524459";

// The SDK encoders take a client and the deployed definition libraries. They never call either,
// so a stub keeps the test offline while still running the SDK's own encoding code.
const encoders = sdkEncoders({} as PublicClient, {
  guardController: "0xc3978841885f8c6f7b408b7264c63842d66d0b2c",
  runtimeRBAC: "0xebf95ea80e5a5576f49b1458babbe5694e01c895",
});

const spec = desiredWiring(cfg, { agent: AGENT });

describe("the rulebook", () => {
  test("registers three functions and whitelists exactly four (target, selector) pairs", () => {
    expect(spec.functions.map((fn) => fn.kind)).toEqual(["swapRoutine", "swapReviewed", "approve"]);
    expect(spec.targets.map((target) => `${target.selector}:${target.target}`)).toEqual([
      `${cfg.selectors.swapRoutine}:${cfg.policy}`,
      `${cfg.selectors.swapReviewed}:${cfg.policy}`,
      `${cfg.selectors.approve}:${cfg.tokens.hwETH}`,
      `${cfg.selectors.approve}:${cfg.tokens.hwUSD}`,
    ]);
  });

  test("the agent only ever signs a routine swap or requests a reviewed one", () => {
    const agentGrants = spec.grants.filter((grant) => grant.roleName === "HOOKRADAR_AGENT");
    const routine = agentGrants.find((grant) => grant.selector === cfg.selectors.swapRoutine);
    expect(routine?.actions).toEqual([TxAction.SIGN_META_REQUEST_AND_APPROVE]);
    const reviewed = agentGrants.find((grant) => grant.selector === cfg.selectors.swapReviewed);
    expect(reviewed?.actions).toEqual([TxAction.EXECUTE_TIME_DELAY_REQUEST]);
    // No execution permission anywhere for the agent.
    for (const grant of agentGrants) {
      for (const action of grant.actions) {
        expect([
          TxAction.EXECUTE_TIME_DELAY_APPROVE,
          TxAction.EXECUTE_TIME_DELAY_CANCEL,
          TxAction.EXECUTE_META_REQUEST_AND_APPROVE,
          TxAction.EXECUTE_META_APPROVE,
          TxAction.EXECUTE_META_CANCEL,
        ]).not.toContain(action);
      }
    }
  });

  test("the handler halves are wired, or every request reverts NoPermission", () => {
    // `_validateExecutionAndHandlerPermissions` checks both selectors; flowReadiness only sees the
    // execution selector, which is why these rows are explicit here.
    const agentGrants = spec.grants.filter((grant) => grant.roleName === "HOOKRADAR_AGENT");
    expect(
      agentGrants.some(
        (grant) =>
          grant.selector === GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR &&
          grant.actions.includes(TxAction.SIGN_META_REQUEST_AND_APPROVE),
      ),
    ).toBe(true);
    expect(
      agentGrants.some(
        (grant) =>
          grant.selector === GUARD_CONTROLLER_FUNCTION_SELECTORS.EXECUTE_WITH_TIMELOCK_SELECTOR &&
          grant.actions.includes(TxAction.EXECUTE_TIME_DELAY_REQUEST),
      ),
    ).toBe(true);
  });

  test("the owner keeps approve and cancel, direct and meta; the broadcaster only executes", () => {
    const owner = spec.grants.find((grant) => grant.roleName === "OWNER_ROLE" && grant.selector === cfg.selectors.swapReviewed);
    expect(owner?.actions).toEqual([
      TxAction.SIGN_META_APPROVE,
      TxAction.SIGN_META_CANCEL,
      TxAction.EXECUTE_TIME_DELAY_APPROVE,
      TxAction.EXECUTE_TIME_DELAY_CANCEL,
    ]);
    const agentRole = spec.grants.filter((grant) => grant.roleName === "HOOKRADAR_AGENT");
    expect(spec.grants.filter((grant) => grant.roleName === "BROADCASTER_ROLE").map((grant) => grant.actions.flat())).toEqual([
      [TxAction.EXECUTE_META_REQUEST_AND_APPROVE],
      [TxAction.EXECUTE_META_APPROVE, TxAction.EXECUTE_META_CANCEL],
      [TxAction.EXECUTE_META_REQUEST_AND_APPROVE],
    ]);
    expect(agentRole.length).toBe(4);
  });
});

describe("guard batch planning", () => {
  test("a fresh account needs three registrations and four whitelist rows", () => {
    const { actions, warnings } = planGuardActions(emptySnapshot(), spec, encoders);
    expect(warnings).toEqual([]);
    expect(actions.map((planned) => planned.kind)).toEqual([
      "REGISTER_FUNCTION",
      "REGISTER_FUNCTION",
      "REGISTER_FUNCTION",
      "ADD_TARGET_TO_WHITELIST",
      "ADD_TARGET_TO_WHITELIST",
      "ADD_TARGET_TO_WHITELIST",
      "ADD_TARGET_TO_WHITELIST",
    ]);
    expect(actions[0]?.description).toContain("swapRoutine");
  });

  test("the encoded actions decode to the signatures, names and actions the contracts expect", () => {
    const { actions } = planGuardActions(emptySnapshot(), spec, encoders);
    const register = actions[0]!;
    expect(register.action.actionType).toBe(GuardConfigActionType.REGISTER_FUNCTION);
    const [signature, operationName, actionsList] = decodeAbiParameters(
      [{ type: "string" }, { type: "string" }, { type: "uint8[]" }],
      register.action.data,
    );
    expect(signature).toBe("swapRoutine((address,address,uint24,int24,address),bool,uint128,uint256)");
    expect(operationName).toBe("HOOKRADAR_ROUTINE_SWAP");
    expect(actionsList).toEqual([TxAction.SIGN_META_REQUEST_AND_APPROVE, TxAction.EXECUTE_META_REQUEST_AND_APPROVE]);

    const whitelist = actions[3]!;
    expect(whitelist.action.actionType).toBe(GuardConfigActionType.ADD_TARGET_TO_WHITELIST);
    const [selector, target] = decodeAbiParameters([{ type: "bytes4" }, { type: "address" }], whitelist.action.data);
    expect(selector).toBe(cfg.selectors.swapRoutine);
    expect(target).toBe(cfg.policy);
  });

  test("a configured account gets an empty batch", () => {
    const snapshot = configuredSnapshot();
    const { actions, warnings } = planGuardActions(snapshot, spec, encoders);
    expect(actions).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test("a registered schema cannot gain actions, so the planner warns instead of reverting", () => {
    const snapshot = emptySnapshot();
    snapshot.schemas[cfg.selectors.swapRoutine] = {
      functionSelector: cfg.selectors.swapRoutine,
      supportedActionsBitmap: 0,
      handlerForSelectors: [cfg.selectors.swapRoutine],
      isGrantRevocable: true,
    };
    const { warnings } = planGuardActions(snapshot, spec, encoders);
    expect(warnings.join(" ")).toContain("cannot gain actions");
  });
});

describe("role batch planning", () => {
  test("a fresh account gets the role, the wallet, then every grant", () => {
    const { actions, warnings } = planRoleActions(emptySnapshot(), spec, encoders, 2n);
    expect(warnings).toEqual([]);
    expect(actions[0]?.kind).toBe("CREATE_ROLE");
    expect(actions[1]?.kind).toBe("ADD_WALLET");
    expect(actions.filter((planned) => planned.kind === "ADD_FUNCTION_TO_ROLE").length).toBe(spec.grants.length);
    // CREATE_ROLE must come before anything that names the role.
    expect(actions[0]?.description).toContain("HOOKRADAR_AGENT");

    const create = decodeAbiParameters(
      [{ type: "string" }, { type: "uint256" }],
      actions[0]!.action.data,
    );
    expect(create).toEqual(["HOOKRADAR_AGENT", 2n]);

    const addWallet = decodeAbiParameters([{ type: "bytes32" }, { type: "address" }], actions[1]!.action.data);
    expect(addWallet[0]).toBe(cfg.agentRole);
    expect(addWallet[1]).toBe(AGENT);

    const firstGrant = actions.find(
      (planned) => planned.kind === "ADD_FUNCTION_TO_ROLE" && planned.description.includes("agent may sign a routine swap"),
    )!;
    const [role, permission] = decodeAbiParameters(
      [{ type: "bytes32" }, { type: "tuple", components: [{ type: "bytes4" }, { type: "uint16" }, { type: "bytes4[]" }] }],
      firstGrant.action.data,
    ) as [Hex, readonly [Hex, number, readonly Hex[]]];
    expect(role).toBe(cfg.agentRole);
    expect(permission[0]).toBe(cfg.selectors.swapRoutine);
    expect(permission[1]).toBe(bitmap([TxAction.SIGN_META_REQUEST_AND_APPROVE]));
    expect(permission[1]).toBe(8);
    expect(permission[2]).toEqual([cfg.selectors.swapRoutine]);
  });

  test("a configured account gets an empty batch", () => {
    const { actions, warnings } = planRoleActions(configuredSnapshot(), spec, encoders, 2n);
    expect(actions).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test("a grant with the wrong actions is REMOVE + ADD in one batch", () => {
    const snapshot = configuredSnapshot();
    const agentRole = snapshot.roles[cfg.agentRole]!;
    agentRole.permissions = agentRole.permissions.filter(
      (row) => row.functionSelector !== cfg.selectors.swapRoutine,
    );
    agentRole.permissions.push({
      functionSelector: cfg.selectors.swapRoutine,
      grantedActionsBitmap: bitmap([TxAction.EXECUTE_META_REQUEST_AND_APPROVE]),
      handlerForSelectors: [cfg.selectors.swapRoutine],
    });
    const { actions } = planRoleActions(snapshot, spec, encoders, 2n);
    expect(actions.map((planned) => planned.kind)).toEqual(["REMOVE_FUNCTION_FROM_ROLE", "ADD_FUNCTION_TO_ROLE"]);
    const [role, selector] = decodeAbiParameters([{ type: "bytes32" }, { type: "bytes4" }], actions[0]!.action.data);
    expect(role).toBe(cfg.agentRole);
    expect(selector).toBe(cfg.selectors.swapRoutine);
  });

  test("a non-revocable grant that is wrong is reported, never silently 'fixed'", () => {
    const snapshot = configuredSnapshot();
    const agentRole = snapshot.roles[cfg.agentRole]!;
    agentRole.permissions = agentRole.permissions.filter(
      (row) => row.functionSelector !== GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR,
    );
    snapshot.schemas[GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR] = {
      functionSelector: GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR,
      supportedActionsBitmap: bitmap([TxAction.EXECUTE_META_REQUEST_AND_APPROVE]),
      handlerForSelectors: [GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR],
      isGrantRevocable: false,
    };
    agentRole.permissions.push({
      functionSelector: GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR,
      grantedActionsBitmap: bitmap([TxAction.EXECUTE_META_REQUEST_AND_APPROVE]),
      handlerForSelectors: [GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR],
    });
    const { warnings } = planRoleActions(snapshot, spec, encoders, 2n);
    expect(warnings.join(" ")).toContain("not revocable");
  });

  test("the migrated role name keeps the engine's protected roles untouched", () => {
    const snapshot = emptySnapshot();
    const { actions } = planRoleActions(snapshot, spec, encoders, 2n);
    const createRoles = actions.filter((planned) => planned.kind === "CREATE_ROLE");
    expect(createRoles.length).toBe(1);
    expect(createRoles[0]?.description).toContain("HOOKRADAR_AGENT");
  });
});

/** A snapshot that claims the account already has everything, so planners produce nothing. */
function configuredSnapshot(): WiringSnapshot {
  const snapshot = emptySnapshot();
  for (const fn of spec.functions) {
    snapshot.schemas[fn.selector] = {
      functionSelector: fn.selector,
      supportedActionsBitmap: bitmap(fn.actions),
      handlerForSelectors: [fn.selector],
      isGrantRevocable: true,
    } satisfies FunctionSchemaView;
  }
  for (const selector of new Set(spec.targets.map((target) => target.selector))) {
    snapshot.whitelists[selector] = spec.targets.filter((target) => target.selector === selector).map((target) => target.target);
  }
  snapshot.roles[cfg.agentRole] = {
    exists: true,
    wallets: [AGENT],
    permissions: grantsFor("HOOKRADAR_AGENT"),
  };
  snapshot.roles[EngineBlox.OWNER_ROLE] = { exists: true, wallets: [], permissions: grantsFor("OWNER_ROLE") };
  snapshot.roles[EngineBlox.BROADCASTER_ROLE] = { exists: true, wallets: [], permissions: grantsFor("BROADCASTER_ROLE") };
  return snapshot;
}

function grantsFor(roleName: string) {
  return spec.grants
    .filter((grant) => grant.roleName === roleName)
    .map((grant: GrantSpec) => ({
      functionSelector: grant.selector,
      grantedActionsBitmap: bitmap(grant.actions),
      handlerForSelectors: grant.handlerForSelectors,
    }));
}

void RoleConfigActionType;
void EngineBlox;
