import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config.js";
import { ruleShape, statusName, summariseBigints, type StatusDocument } from "../src/status.js";

describe("status document", () => {
  test("plain words for the three selectors, no whitelist described as a spend limit", () => {
    const rules = ruleShape(loadConfig([], {}));
    expect(rules.map((rule) => rule.name)).toEqual(["swapRoutine", "swapReviewed", "approve(address,uint256)"]);
    expect(rules[0]?.shape).toContain("capped at routineCap");
    expect(rules[1]?.shape).toContain("held for the timelock");
    expect(rules.map((rule) => rule.shape).join(" ")).not.toContain("spend limit");
  });

  test("bigints serialize as decimal strings so JSON consumers do not lose precision", () => {
    const doc: StatusDocument = {
      chainId: 11155111,
      explorer: "https://sepolia.etherscan.io",
      generatedAt: "2026-12-06T00:00:00.000Z",
      roles: [],
      rules: [],
      pending: [],
      swaps: [
        {
          account: "0x1111111111111111111111111111111111111111",
          hook: "0x0000000000000000000000000000000000000000",
          route: 0,
          amountIn: 100_000_000_000_000_000n,
          settled: 99_000_000_000_000_000n,
          txHash: `0x${"1".repeat(64)}`,
          blockNumber: 123n,
          link: "https://sepolia.etherscan.io/tx/0x1",
          formatted: { amountIn: "0.100000", settled: "0.099000" },
        },
      ],
      recordedTransactions: {},
      heldRequests: [],
      errors: [],
    };
    const json = JSON.parse(summariseBigints(doc)) as Record<string, unknown>;
    expect((json.swaps as { amountIn: string }[])[0]?.amountIn).toBe("100000000000000000");
    expect((json.swaps as { blockNumber: string }[])[0]?.blockNumber).toBe("123");
    expect(json.generatedAt).toBe("2026-12-06T00:00:00.000Z");
  });

  test("tx status names match the engine enum", () => {
    expect(statusName(1)).toBe("PENDING");
    expect(statusName(5)).toBe("COMPLETED");
    expect(statusName(6)).toBe("FAILED");
    expect(statusName(99)).toBe("99");
  });
});
