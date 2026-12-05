import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tempLogPath } from "./helpers";

const packageRoot = join(import.meta.dir, "..");

describe("demo", () => {
  test("bun src/demo.ts --dry tells the full story against the fixture", () => {
    const logPath = tempLogPath("demo");
    const result = spawnSync("bun", ["src/demo.ts", "--dry", "--no-llm"], {
      cwd: packageRoot,
      env: { ...process.env, HOOKWATCH_RUN_LOG: logPath },
      encoding: "utf8",
      timeout: 30_000,
    });

    expect(result.status).toBe(0);
    const stdout = result.stdout;
    expect(stdout).toContain("dry run on fixture");
    expect(stdout).toContain("18.00% short, proof #0");
    // The no-hook pool is a candidate again: it pays 0.999 and has the best quote, so
    // the trader routes through it instead of a hooked pool.
    expect(stdout).toContain("routed through hwUSD/hwETH 0.30% (no hook)");
    expect(stdout).toContain("estimated loss avoided");
    expect(stdout).toContain("0.17982 hwETH = 0.999 × 18.00%");
    expect(stdout).toContain("refused: hwUSD/hwETH 0.30% + planted quote-dodging hook");
    expect(stdout).toContain("flagged: settled below quote, source: ens+onchain");
    expect(stdout).toContain("ENS + on-chain records");
    // A quote revert is not a recorded shortfall; this fixture has none, so the
    // narration must never use that word.
    expect(stdout).not.toContain("has recorded a shortfall");

    expect(existsSync(logPath)).toBe(true);
    const lines = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.some((l) => l.agent === "canary" && l.action === "swap" && l.proofId === "0")).toBe(true);
    expect(lines.some((l) => l.agent === "trader" && l.action === "swap" && l.mode === "Protect")).toBe(true);
    // Both agents' ENS identities are stamped onto every canary/trader line.
    expect(lines.filter((l) => l.agent === "canary").every((l) => l.ens === "canary.hookwatch.eth")).toBe(true);
    expect(lines.filter((l) => l.agent === "trader").every((l) => l.ens === "trader.hookwatch.eth")).toBe(true);
    expect(lines.at(-1)).toMatchObject({ agent: "system", action: "demo", traderOutcome: "swapped" });
  });

  test("--dry and --live are mutually exclusive", () => {
    const result = spawnSync("bun", ["src/demo.ts", "--dry", "--live"], {
      cwd: packageRoot,
      env: { ...process.env, HOOKWATCH_RUN_LOG: tempLogPath("conflict") },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("mutually exclusive");
  });
});
