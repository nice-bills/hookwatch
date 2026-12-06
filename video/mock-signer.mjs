// TEST-ONLY signer for previews. It holds no key, signs nothing and sends nothing:
// it returns a fake address and fake transaction hashes, and fake success receipts for them.
// For the real recording, point HOOKRADAR_SIGNER at your own module with the same shape:
//   export const address = "0x…";                       // your Sepolia test wallet
//   export async function sendTransaction(tx) { … return hash; }   // tx = { from, to, data, value }
//   (optional) export async function getTransactionReceipt(hash) { … }  // else read from Sepolia RPC
import { randomBytes } from "node:crypto";

export const mock = true;
export const address = "0x000000000000000000000000000000000000dead";
const fake = new Set();

export async function sendTransaction(tx) {
  await new Promise((r) => setTimeout(r, 900)); // a wallet takes a moment
  const hash = "0x" + randomBytes(32).toString("hex");
  fake.add(hash);
  console.log(`  [mock-signer] would sign tx to ${tx.to} (data ${String(tx.data).slice(0, 10)}…), fake hash ${hash.slice(0, 12)}…`);
  return hash;
}

export async function getTransactionReceipt(hash) {
  if (!fake.has(hash)) return null;
  await new Promise((r) => setTimeout(r, 1200));
  return { transactionHash: hash, status: "0x1", blockNumber: "0x0" };
}
