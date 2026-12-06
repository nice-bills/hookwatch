import { describe, expect, test } from "bun:test";
import {
  readReputation,
  reputationSummary,
  type ReputationReader,
} from "../src/reputation.js";

const HOOK = "0x191339C561F3cd9e05e71C235859467F3d544044";
const NAME = "191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth";

function readerFor(values: Record<string, string | null>): {
  read: ReputationReader;
  seen: Array<{ name: string; key: string }>;
} {
  const seen: Array<{ name: string; key: string }> = [];
  const read: ReputationReader = async (name, key) => {
    seen.push({ name, key });
    return values[key] ?? null;
  };
  return { read, seen };
}

describe("ENS reputation records (offline)", () => {
  test("reads all five hookwatch.* keys for the hook name", async () => {
    const { read, seen } = readerFor({
      "hookwatch.status": "clean",
      "hookwatch.clean": "4",
      "hookwatch.shortfalls": "1",
      "hookwatch.worst-gap-bps": "1800",
      "hookwatch.last-proof": "7",
    });
    const reputation = await readReputation(HOOK, read);
    expect(reputation).toEqual({
      status: "clean",
      cleanTrades: 4,
      shortfalls: 1,
      worstGapBps: 1800,
      lastProof: 7,
    });
    expect(seen.map((entry) => entry.key).sort()).toEqual([
      "hookwatch.clean",
      "hookwatch.last-proof",
      "hookwatch.shortfalls",
      "hookwatch.status",
      "hookwatch.worst-gap-bps",
    ]);
    expect(seen.every((entry) => entry.name === NAME)).toBe(true);
  });

  test("returns null only when ENS answered nothing", async () => {
    const { read } = readerFor({});
    expect(await readReputation(HOOK, read)).toBeNull();
  });

  test("an unresolved hook is unknown with zero counts, not null", async () => {
    const { read } = readerFor({
      "hookwatch.status": "unknown",
      "hookwatch.clean": "0",
      "hookwatch.shortfalls": "0",
      "hookwatch.worst-gap-bps": "0",
    });
    expect(await readReputation(HOOK, read)).toEqual({
      status: "unknown",
      cleanTrades: 0,
      shortfalls: 0,
      worstGapBps: 0,
      lastProof: null,
    });
  });

  test("a missing status is a failed read, never derived from the counts", async () => {
    expect(await readReputation(HOOK, readerFor({ "hookwatch.clean": "2" }).read)).toBeNull();
    expect(
      await readReputation(HOOK, readerFor({ "hookwatch.shortfalls": "1" }).read),
    ).toBeNull();
  });

  test("any failed or missing count read returns null, so a shortfall cannot be lost", async () => {
    // The review's case: status and shortfalls fail, but `clean` answered "5". The
    // old code derived "clean" from that partial answer.
    const partial = await readReputation(
      HOOK,
      readerFor({ "hookwatch.clean": "5", "hookwatch.worst-gap-bps": "0" }).read,
    );
    expect(partial).toBeNull();

    const read: ReputationReader = async (_name, key) => {
      if (key === "hookwatch.shortfalls") throw new Error("rpc down");
      if (key === "hookwatch.status") return "clean";
      if (key === "hookwatch.clean") return "4";
      if (key === "hookwatch.worst-gap-bps") return "0";
      return null;
    };
    expect(await readReputation(HOOK, read)).toBeNull();
  });

  test("ignores junk numbers and empty proof ids", async () => {
    const reputation = await readReputation(
      HOOK,
      readerFor({
        "hookwatch.status": "clean",
        "hookwatch.clean": "lots",
        "hookwatch.shortfalls": "-1",
        "hookwatch.worst-gap-bps": "0",
        "hookwatch.last-proof": "not-a-number",
      }).read,
    );
    expect(reputation).toEqual({
      status: "clean",
      cleanTrades: 0,
      shortfalls: 0,
      worstGapBps: 0,
      lastProof: null,
    });
  });

  test("an empty count record is unreadable, not zero", async () => {
    const reputation = await readReputation(
      HOOK,
      readerFor({
        "hookwatch.status": "clean",
        "hookwatch.clean": "4",
        "hookwatch.shortfalls": "",
        "hookwatch.worst-gap-bps": "0",
      }).read,
    );
    expect(reputation).toBeNull();
  });

  test("summarises in one line with correct plurals", () => {
    expect(
      reputationSummary({
        status: "clean",
        cleanTrades: 4,
        shortfalls: 1,
        worstGapBps: 1800,
        lastProof: 3,
      }),
    ).toBe("ENS record: 4 clean trades, 1 shortfall, worst gap 1800 bps");
    expect(
      reputationSummary({
        status: "clean",
        cleanTrades: 1,
        shortfalls: 0,
        worstGapBps: 0,
        lastProof: null,
      }),
    ).toBe("ENS record: 1 clean trade, 0 shortfalls, worst gap 0 bps");
  });
});
