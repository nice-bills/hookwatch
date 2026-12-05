import { describe, expect, test } from "bun:test";
import type { HandlerOptions } from "@elizaos/core";
import { hookRadarPlugin } from "../src/plugin.js";
import { sepoliaOnline } from "./live.js";

const PLANTED = "0x191339c561f3cd9e05e71c235859467f3d544044";
const HONEST = "0xfe0f9f28128bfcbb1f4e3da46a68faa510490044";
const plugin = hookRadarPlugin();
const action = plugin.actions![0];

const run = async (hook: string) =>
  action.handler({} as never, { content: { text: "check this hook" } } as never, undefined, {
    parameters: { hook },
  } as HandlerOptions);

const online = await sepoliaOnline();

describe("elizaOS plugin", () => {
  test("registers CHECK_UNISWAP_V4_HOOK", () => {
    expect(plugin.actions?.map((a) => a.name)).toContain("CHECK_UNISWAP_V4_HOOK");
  });

  test.skipIf(!online)("flags the planted hook", async () => {
    const result = await run(PLANTED);
    expect(result.success).toBe(true);
    expect(result.text).toContain("flagged");
  }, 30_000);

  test.skipIf(!online)("clears the honest hook", async () => {
    const result = await run(HONEST);
    expect(result.success).toBe(true);
    expect(result.text).toContain("clean");
  }, 30_000);
});
