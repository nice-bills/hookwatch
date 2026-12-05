import { describe, expect, test } from "bun:test";
import { checkHookTool } from "../src/tools.js";
import { sepoliaOnline } from "./live.js";

const PLANTED = "0x191339c561f3cd9e05e71c235859467f3d544044";
const HONEST = "0xfe0f9f28128bfcbb1f4e3da46a68faa510490044";

const online = await sepoliaOnline();

describe("langchain checkHook tool against live Sepolia", () => {
  test.skipIf(!online)("flags the planted hook", async () => {
    const verdict = (await checkHookTool.invoke({ hook: PLANTED })) as { status: string };
    expect(verdict.status).toBe("flagged");
  }, 30_000);

  test.skipIf(!online)("clears the honest hook", async () => {
    const verdict = (await checkHookTool.invoke({ hook: HONEST })) as { status: string };
    expect(verdict.status).toBe("clean");
  }, 30_000);
});
