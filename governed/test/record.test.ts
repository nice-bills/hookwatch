import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";
import {
  appendTx,
  emptyRecord,
  readRecord,
  rememberHeldRequest,
  resolveHeldRequest,
  updateRecord,
  writeRecord,
} from "../src/record.js";

const HASH: Hex = "0x1111111111111111111111111111111111111111111111111111111111111111";

function tempRecordPath(): string {
  return join(mkdtempSync(join(tmpdir(), "governed-record-")), "deployment.sepolia.json");
}

describe("deployment record", () => {
  test("a missing file reads as null, not as an error", () => {
    expect(readRecord(tempRecordPath())).toBeNull();
  });

  test("round-trips addresses, ids and hashes", () => {
    const path = tempRecordPath();
    const record = emptyRecord(11155111, "https://sepolia.etherscan.io");
    record.account = "0xaD13dAD9C54f392629B25A16b68C784970524459";
    record.roles = { HOOKRADAR_AGENT: "0xabc" };
    appendTx(record, "mint", HASH);
    writeRecord(path, record);

    const read = readRecord(path);
    expect(read?.account).toBe(record.account);
    expect(read?.transactions?.mint).toEqual([HASH]);
    expect(read?.version).toBe(1);
  });

  test("an update merges instead of replacing: a later script cannot drop the mint", () => {
    const path = tempRecordPath();
    const first = emptyRecord(11155111, "https://sepolia.etherscan.io");
    appendTx(first, "mint", HASH);
    writeRecord(path, first);

    const merged = updateRecord(path, 11155111, "https://sepolia.etherscan.io", { account: "0x2222222222222222222222222222222222222222" });
    expect(merged.account).toBe("0x2222222222222222222222222222222222222222");
    expect(merged.transactions?.mint).toEqual([HASH]);
  });

  test("held requests are remembered once and keep their resolution", () => {
    const record = emptyRecord(11155111, "https://sepolia.etherscan.io");
    const request = { txId: "1", txHash: HASH, purpose: "swapReviewed 3 hwETH", createdAt: new Date().toISOString() };
    rememberHeldRequest(record, request);
    rememberHeldRequest(record, request);
    expect(record.heldRequests).toHaveLength(1);

    resolveHeldRequest(record, "1", "approved");
    expect(record.heldRequests?.[0]?.resolved).toBe("approved");
  });

  test("a corrupt record fails loudly instead of being overwritten", () => {
    const path = tempRecordPath();
    writeRecord(path, { ...emptyRecord(11155111, "explorer"), version: 2 as never });
    expect(() => readRecord(path)).toThrow(/unsupported record version/);
  });
});
