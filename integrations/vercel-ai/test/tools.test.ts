import { describe, expect, test } from "bun:test";
import { hookRadarTools } from "../src/tools.js";
import { sepoliaOnline } from "./live.js";

const PLANTED = "0x191339c561f3cd9e05e71c235859467f3d544044";
const HONEST = "0xfe0f9f28128bfcbb1f4e3da46a68faa510490044";

type Executable = { execute: (input: never, options: never) => Promise<unknown> };
const run = (t: unknown, input: object) =>
  (t as Executable).execute(input as never, { toolCallId: "test", messages: [] } as never);

const online = await sepoliaOnline();

describe("vercel-ai tools against live Sepolia", () => {
  test.skipIf(!online)("checkHook flags the planted hook", async () => {
    const tools = hookRadarTools();
    const verdict = (await run(tools.checkHook, { hook: PLANTED })) as { status: string };
    expect(verdict.status).toBe("flagged");
  }, 30_000);

  test.skipIf(!online)("checkHook clears the honest hook", async () => {
    const tools = hookRadarTools();
    const verdict = (await run(tools.checkHook, { hook: HONEST })) as { status: string };
    expect(verdict.status).toBe("clean");
  }, 30_000);

  test.skipIf(!online)("recentProofs returns the planted hook", async () => {
    const tools = hookRadarTools();
    const proofs = (await run(tools.recentProofs, { limit: 20 })) as { hook: string }[];
    expect(proofs.some((p) => p.hook.toLowerCase() === PLANTED)).toBe(true);
  }, 30_000);
});
