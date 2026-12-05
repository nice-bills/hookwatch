import { describe, expect, test } from "bun:test";
import { hookRadarActionProvider } from "../src/provider.js";
import { sepoliaOnline } from "./live.js";

const PLANTED = "0x191339c561f3cd9e05e71c235859467f3d544044";
const HONEST = "0xfe0f9f28128bfcbb1f4e3da46a68faa510490044";

const online = await sepoliaOnline();
const provider = hookRadarActionProvider();
const actions = provider.getActions();
const action = (name: string) => {
  const found = actions.find((a) => a.name === name);
  if (!found) throw new Error(`missing action ${name}`);
  return found;
};

describe("agentkit ActionProvider", () => {
  test("exposes the two documented action names", () => {
    expect(actions.map((a) => a.name)).toEqual(["check_uniswap_v4_hook", "guard_swap_route"]);
  });

  test("only supports Sepolia", () => {
    expect(provider.supportsNetwork({ protocolFamily: "evm", chainId: "11155111" })).toBe(true);
    expect(provider.supportsNetwork({ protocolFamily: "evm", chainId: "8453" })).toBe(false);
  });

  test.skipIf(!online)("check_uniswap_v4_hook flags the planted hook", async () => {
    const verdict = JSON.parse(await action("check_uniswap_v4_hook").invoke({ hook: PLANTED }));
    expect(verdict.status).toBe("flagged");
  }, 30_000);

  test.skipIf(!online)("check_uniswap_v4_hook clears the honest hook", async () => {
    const verdict = JSON.parse(await action("check_uniswap_v4_hook").invoke({ hook: HONEST }));
    expect(verdict.status).toBe("clean");
  }, 30_000);

  test.skipIf(!online)("guard_swap_route refuses a route with the planted hook", async () => {
    const guard = JSON.parse(await action("guard_swap_route").invoke({ hooks: [HONEST, PLANTED] }));
    expect(guard.ok).toBe(false);
    expect(guard.decision).toBe("refuse");
  }, 30_000);

  test.skipIf(!online)("guard_swap_route okays an all-clean route", async () => {
    const guard = JSON.parse(await action("guard_swap_route").invoke({ hooks: [HONEST] }));
    expect(guard.ok).toBe(true);
    expect(guard.decision).toBe("ok");
  }, 30_000);
});
