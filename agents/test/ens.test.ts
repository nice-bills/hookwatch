import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_HOOKS_NAMESPACE, hookEnsName, hooksNamespace } from "../src/ens";

const HOOK = "0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044";

describe("hook ENS names", () => {
  afterEach(() => {
    delete process.env.HOOKWATCH_ENS_NAMESPACE;
  });

  test("matches the ENS lane scheme: lowercase hex, no 0x, hooks.hookwatch.eth", () => {
    expect(hookEnsName(HOOK)).toBe(
      "fe0f9f28128bfcbb1f4e3da46a68faa510490044.hooks.hookwatch.eth",
    );
    expect(hookEnsName("0x3000000000000000000000000000000000000002")).toBe(
      "3000000000000000000000000000000000000002.hooks.hookwatch.eth",
    );
  });

  test("namespace is configurable through HOOKWATCH_ENS_NAMESPACE", () => {
    expect(hooksNamespace()).toBe(DEFAULT_HOOKS_NAMESPACE);
    process.env.HOOKWATCH_ENS_NAMESPACE = "Hooks.Local.Test";
    expect(hooksNamespace()).toBe("hooks.local.test");
    expect(hookEnsName(HOOK)).toBe(
      "fe0f9f28128bfcbb1f4e3da46a68faa510490044.hooks.local.test",
    );
    expect(hookEnsName(HOOK, "custom.eth")).toBe(
      "fe0f9f28128bfcbb1f4e3da46a68faa510490044.custom.eth",
    );
  });

  test("rejects a string that is not a 20-byte address", () => {
    expect(() => hookEnsName("disclosed-fee")).toThrow(/invalid hook address/);
    expect(() => hookEnsName("0x1234")).toThrow(/invalid hook address/);
  });
});
