# Integrating Hook Watch

Hook Watch proves one thing: whether a hook paid what the official V4Quoter promised
on a swap through the Hook Watch router, at identical state. This page shows the
three ways to use that, and the limits you must not paper over.

Contract: `contracts/src/interfaces/IHookWatch.sol` (frozen).
Address: `deployments/11155111.json` → `hookWatch`.
ENS: `<lowercase hook hex, no 0x>.hooks.hookwatch.eth`.

## Solidity

### Route in Protect mode (simplest safe default)

`guardedSwap(..., IHookWatch.Mode.Protect, ...)` reverts with
`Shortfall(hook, quoted, settled)` if the swap settles below the quote. No status
read, no extra gas, and a bad hook can never take your funds.

```solidity
// foundry remapping: hookwatch/=lib/hookwatch/  (or the path to this repo)
import {IHookWatch} from "hookwatch/contracts/src/interfaces/IHookWatch.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {ERC20} from "solmate/src/tokens/ERC20.sol";

IHookWatch watch = IHookWatch(0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB);

// The router pulls amountIn of the input token from *this* contract, so approve it first.
ERC20(input).approve(address(watch), amountIn);

uint256 settled = watch.guardedSwap(
    key,
    zeroForOne,
    amountIn,
    minOut,                       // your price guard
    IHookWatch.Mode.Protect,
    ""                            // hookData
);
```

Worked example: `contracts/src/examples/GuardedHookConsumer.sol` → `ProtectRouter`.
Tests: `contracts/test/ExampleConsumer.t.sol`.

### Check the record before routing

```solidity
if (watch.isFlagged(address(key.hooks))) revert HookFlagged(address(key.hooks));
```

`FlagCheckedRouter` in the same file does this and then routes in Protect mode. The
pre-check is only a cache for a clearer error and some saved gas; Protect mode is
what guarantees the quote. `isFlagged` is `shortfalls > 0`; a hook Hook Watch has
never seen is not flagged, so keep Protect mode on.

## TypeScript

```ts
import { checkHook, guardedSwap, listProofs, watchShortfalls } from "@hookwatch/sdk";

const verdict = await checkHook(hook, { rpcUrl, hookWatch });
if (verdict.status !== "clean") {
  throw new Error(`refusing ${hook}: ${verdict.status}`); // "unknown" is not clean
}

const result = await guardedSwap(walletClient, {
  key, zeroForOne, amountIn,
  minOut,        // always set a price guard: clean is not "fair price"
  mode: "protect",
  hookWatch,
});
```

- `guardedSwap` refuses chain id 1 and every chain except Sepolia (11155111) and a
  local anvil (31337), approves the
  exact input when needed, and parses `quoted`/`settled`/`clean`/`proofId` from the
  receipt. `ShortfallError` means Protect mode refused the swap.
- `listProofs()` reads every `ShortfallProof`; `watchShortfalls(cb)` polls for new
  ones and returns a stop function.
- `checkHook` merges the ENS mirror and the on-chain record, and `flagged` wins if
  they disagree. `source` is `ens`, `onchain`, or `ens+onchain`.
- CLI: `bun sdk/bin/hookwatch.ts check|name|proofs|swap ...`; defaults come from
  `deployments/11155111.json` and `config/sepolia.json`, `--rpc` overrides, `--json`
  for machines.

## Plain ENS lookup with any ENS library

No Hook Watch code needed: read five text records through the ENS Universal Resolver
on Sepolia (`0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe`). ENSIP-10 wildcard
resolution is what makes a single `hooks.hookwatch.eth` work for every hook.

| Text record | Meaning |
|---|---|
| `hookwatch.status` | `clean` or `flagged` |
| `hookwatch.clean` | clean guarded swaps (decimal string) |
| `hookwatch.shortfalls` | shortfall count |
| `hookwatch.worst-gap-bps` | largest `(quoted - settled) * 10_000 / quoted` |
| `hookwatch.last-proof` | latest proof id; empty string = no proof |
| `agent-context` | ENSIP-26 description for agents |

`client` is any viem public client on Sepolia (or a fork of it).

```ts
import { getEnsText } from "viem/ens";
const name = `${hook.toLowerCase().replace(/^0x/, "")}.hooks.hookwatch.eth`;
const status = await getEnsText(client, {
  name,
  key: "hookwatch.status",
  universalResolverAddress: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe",
});
// "clean" | "flagged" | null (null = no record; not clean)
```

| `hookwatch.status` | Meaning |
|---|---|
| `clean` | every guarded swap through Hook Watch paid at least the quote |
| `flagged` | at least one guarded swap paid less than its own quote |

Missing record and empty `last-proof` both mean "no proof", never `0`.

## Honest limits (do not hide these)

- The proof is "this hook paid Hook Watch less than its own quote at identical
  state". It is **not proof of intent**.
- **Clean means clean on trades through Hook Watch.** A hook can treat other
  routers differently. Route through Hook Watch in Protect mode to get the
  guarantee.
- An **honest hook can be flagged**: per-router fees or an allowlist make the quote
  (which runs with the Quoter as sender) differ from the real swap.
- **Clean is not "fair price".** A hook can overcharge in both quote and swap. Set
  `minOut`.
- A hook that reverts the quote, or cheats on the input side, makes the swap revert:
  no loss, but **no record** either.
- Clean-trade counts are cheap to inflate. Never rank hooks by them; refuse flagged
  hooks and take the best quote.
- The `Swap` event amount minus settled is the "hook take". It flags honest fees
  too, so it is information only, never proof.
- `unknown` (no ENS record and no on-chain trades) is not clean. Probe the hook with
  a Report-mode swap yourself if you need a verdict.
