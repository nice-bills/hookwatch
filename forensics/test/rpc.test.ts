import { describe, expect, test } from "bun:test";
import { isExecutionRevert } from "../src/rpc";

describe("isExecutionRevert", () => {
  test("treats a contract revert as a result", () => {
    expect(isExecutionRevert(new Error("Execution reverted for an unknown reason."))).toBe(
      true,
    );
    expect(isExecutionRevert(new Error("execution reverted: NotEnoughLiquidity"))).toBe(
      true,
    );
    expect(isExecutionRevert(new Error("VM Exception while processing transaction: revert"))).toBe(
      true,
    );
  });

  test("does not swallow transport errors or rate limits", () => {
    expect(isExecutionRevert(new Error("HTTP request failed."))).toBe(false);
    expect(isExecutionRevert(new Error("Request timed out"))).toBe(false);
    expect(isExecutionRevert(new Error("429 Too Many Requests"))).toBe(false);
    expect(isExecutionRevert(new Error("fetch failed"))).toBe(false);
  });

  test("does not treat missing archive state as a revert", () => {
    expect(isExecutionRevert(new Error("missing trie node"))).toBe(false);
    expect(isExecutionRevert(new Error("historical state is not available"))).toBe(
      false,
    );
    expect(isExecutionRevert(new Error("Archive requests require a personal token"))).toBe(
      false,
    );
  });
});
