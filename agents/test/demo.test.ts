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
    expect(stdout).toContain("routed through hwUSD/hwETH 0.30% + disclosed-fee hook");
    expect(stdout).toContain("estimated loss avoided");
    expect(stdout).toContain("0.17982 hwETH = 0.999 × 18.00%");
    expect(stdout).toContain("refused: hwUSD/hwETH 0.30% + planted quote-dodging hook");

    expect(existsSync(logPath)).toBe(true);
    const lines = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.some((l) => l.agent === "canary" && l.action === "swap" && l.proofId === "0")).toBe(true);
    expect(lines.some((l) => l.agent === "trader" && l.action === "swap" && l.mode === "Protect")).toBe(true);
    expect(lines.at(-1)).toMatchObject({ agent: "system", action: "demo", traderOutcome: "swapped" });
  });
});
