# Hook Watch quickstart

Five minutes from zero to a guarded swap. Everything here is Sepolia (chain id
`11155111`) or a local fork of it. There is no mainnet deployment; writes to chain
id 1 are refused by the SDK.

## 1. Install

```bash
cd sdk
bun install
```

The SDK is `@hookwatch/sdk` (`sdk/src/index.ts`). To get the `hookwatch` command on
your PATH, run `bun link` inside `sdk/`; otherwise use
`bun sdk/bin/hookwatch.ts` from the repo root.

Addresses come from `deployments/11155111.json` and `config/sepolia.json` (copy the
current values from there; the ones below are examples). Every call takes an explicit
`rpcUrl`/`hookWatch`, so you can point at a local anvil fork without editing
anything. `hookwatch check` exits 0 only for `clean`; `flagged` and `unknown` exit 2.

## 2. Check a hook before you route

```ts
import { checkHook, hookEnsName } from "@hookwatch/sdk";

const hook = "0x191339C561F3cd9e05e71C235859467F3d544044";
const name = hookEnsName(hook);
// 191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth

const verdict = await checkHook(hook, {
  rpcUrl: "https://ethereum-sepolia-rpc.publicnode.com",
  hookWatch: "0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732",
});

if (verdict.status !== "clean") throw new Error(`refusing ${name}: ${verdict.status}`);
```

`status` is `clean`, `flagged`, or **`unknown`**. `unknown` means Hook Watch has no
record for that hook; it is not a clean bill of health. `source` says whether the
verdict came from ENS, the on-chain record, or both.

CLI:

```bash
bun sdk/bin/hookwatch.ts check 0x191339C561F3cd9e05e71C235859467F3d544044 \
  --rpc https://ethereum-sepolia-rpc.publicnode.com
# or: hookwatch check <hook> --json
```

## 3. Swap through Hook Watch in Protect mode

```ts
import { guardedSwap } from "@hookwatch/sdk";
import { createWalletClient, http } from "viem";
import { sepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";

const wallet = createWalletClient({
  account: privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`),
  chain: sepolia,
  transport: http("http://127.0.0.1:8549"), // anvil fork after scripts/e2e.sh
});

const result = await guardedSwap(wallet, {
  key: {
    currency0: "0x235d1212952700b41e41D85564e4b6934cF4b2Bb",
    currency1: "0xBFF633e3b4e1F0C9bD76F734062AeD0fa677ce8E",
    fee: 3000,
    tickSpacing: 60,
    hooks: "0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044",
  },
  zeroForOne: true,
  amountIn: 10_000_000_000_000n,
  minOut: 0n,
  mode: "protect", // a shortfall reverts; nothing is recorded
  hookWatch: "0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB", // example: use your fork's router from scripts/e2e.sh; live Sepolia is 0x4d8Cec2C…
});
// { quoted, settled, clean, proofId?, txHash }
```

`guardedSwap` approves exactly `amountIn` when the allowance is short, sends the
transaction, and reads the verdict from the receipt's `GuardedSwap` event. A
shortfall throws `ShortfallError` in Protect mode.

CLI (pool names come from `deployments/11155111.json`):

```bash
bun sdk/bin/hookwatch.ts swap --pool disclosedFee --amount 0.00001 --mode protect --dry
bun sdk/bin/hookwatch.ts swap --pool disclosedFee --amount 0.00001 --mode protect
```

## 4. Read the proofs

```ts
import { listProofs, watchShortfalls } from "@hookwatch/sdk";

const proofs = await listProofs({ rpcUrl, hookWatch });
// [{ proofId, hook, poolId, trader, amountIn, quoted, settled, gapBps, blockNumber }]

const stop = watchShortfalls((proof) => {
  console.log(`hook ${proof.hook} paid ${proof.gapBps} bps short (proof #${proof.proofId})`);
}, { rpcUrl, hookWatch });
// later: stop()
```

CLI:

```bash
bun sdk/bin/hookwatch.ts proofs --rpc http://127.0.0.1:8549
```

## 5. Full local run

```bash
./scripts/e2e.sh    # anvil fork -> deploy -> agents -> ENS -> keeper -> lookup
```

Then point any CLI command at the fork (the script uses port 8549):

```bash
bun sdk/bin/hookwatch.ts check 0x191339C561F3cd9e05e71C235859467F3d544044 \
  --rpc http://127.0.0.1:8549
bun sdk/bin/hookwatch.ts swap --pool quoteDodging --amount 0.00001 --mode report \
  --rpc http://127.0.0.1:8549
```

Only anvil test keys are accepted for writes (`--private-key`, default key #0).
