import { describe, expect, test } from "bun:test";
import { runCanary } from "../src/agentA";
import { isZeroAddress } from "../src/types";
import { fixture, poolByLabel, tempLogPath } from "./helpers";
import { RunLogger } from "../src/log";
import { readFileSync } from "node:fs";

describe("agent A (canary)", () => {
  test("swaps provably through every given pool and logs quoted vs settled", async () => {
    const logPath = tempLogPath("canary");
    const logger = new RunLogger({ echo: false, filePath: logPath });
    const { deployment, chain } = fixture({ logger });
    const pools = deployment.pools.filter((p) => !isZeroAddress(p.hooks));
    const result = await runCanary({ chain, pools, amountIn: 10n ** 15n, logger });

    expect(result.swaps).toHaveLength(2);
    expect(result.shortfalls).toHaveLength(1);
    expect(result.shortfalls[0].pool.label).toContain("planted");
    expect(result.shortfalls[0].gapBps).toBe(1800n);
    expect(result.shortfalls[0].proofId).toBe(0n);
    expect(result.shortfalls[0].proof?.settled).toBe(819_180_000_000_000n);

    const swapLines = logger.records.filter((r) => r.action === "swap");
    expect(swapLines).toHaveLength(2);
    const planted = swapLines.find((r) => String(r.pool).includes("planted"))!;
    expect(planted.clean).toBe(false);
    expect(planted.gapBps).toBe(1800n);
    expect(planted.proofId).toBe(0n);
    expect(planted.quoted).not.toBe(planted.settled);

    const lines = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.some((l) => l.action === "swap" && l.proofId === "0" && l.gapBps === "1800")).toBe(true);
    expect(lines.at(-1).action).toBe("done");
  });

  test("honest pools are logged clean with no proof", async () => {
    const { deployment, chain, logger } = fixture();
    const pool = poolByLabel(deployment, "disclosed-fee");
    const result = await runCanary({ chain, pools: [pool], amountIn: 10n ** 15n, logger });
    expect(result.shortfalls).toHaveLength(0);
    const swap = logger.records.find((r) => r.action === "swap")!;
    expect(swap.clean).toBe(true);
    expect(swap.proofId).toBeUndefined();
  });

  test("reads quoted/settled/clean from the swap result; never quotes or guesses a proof id", async () => {
    const { deployment, chain, logger } = fixture();
    const pool = poolByLabel(deployment, "planted");
    const guarded = new Proxy(chain, {
      get(target, prop) {
        if (prop === "quote") {
          return async () => {
            throw new Error("canary must not take a separate off-chain quote");
          };
        }
        if (prop === "proofCount") {
          return async () => {
            throw new Error("canary must not guess proofCount() - 1");
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const result = await runCanary({ chain: guarded, pools: [pool], amountIn: 10n ** 15n, logger });
    expect(result.shortfalls).toHaveLength(1);
    expect(result.shortfalls[0].quoted).toBe(999_000_000_000_000n);
    expect(result.shortfalls[0].settled).toBe(819_180_000_000_000n);
    expect(result.shortfalls[0].clean).toBe(false);
    expect(result.shortfalls[0].proofId).toBe(0n);
  });
});
