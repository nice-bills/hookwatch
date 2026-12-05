# Red team: evasive hooks vs. Hook Radar

Planted attacker hooks in [`contracts/src/redteam/RedTeamHooks.sol`](../contracts/src/redteam/RedTeamHooks.sol),
tested against the real v4-periphery `Quoter` and the unmodified `HookWatch` in
[`contracts/test/RedTeam.t.sol`](../contracts/test/RedTeam.t.sol). Nothing here is deployed anywhere.

Run:

```sh
export PATH=~/.foundry/bin:$PATH
forge test --match-path contracts/test/RedTeam.t.sol --out out-redteam --cache-path cache-redteam
```

Setup for every number below: `amountIn = 1e15`, 0.30% fee, price 1:1, liquidity `1e18` in `-120..120`,
`zeroForOne`, skim `bps = 1800` (18%, exaggerated so the numbers are obvious). An honest pool pays
**996,006,981,039,903**; an 18% output skim leaves **816,725,724,452,721**.

`caught` means: Report mode recorded a shortfall and proof, or Protect mode reverted with `Shortfall`.
"Loss" is what the trader actually gives up when trading **through Hook Radar in Protect mode**.

## Results

| # | Hook | Trick | Caught? | Loss through Hook Radar, Protect | Quoted → settled (Report) | Note |
|---|------|-------|---------|----------------------------------|--------------------------|------|
| 1 | `QuoterSenderDodger` | honest when `sender == quoter`, skims everyone else | **yes** (Report records, Protect reverts) | **0** | 996.0e12 → 816.7e12 | Baseline. The Quoter is a different contract, so the sender check works. |
| 2 | `RouterFriendlyHook` | honest when `sender == HookWatch`, skims everyone else | **no** | **0** | 816.7e12 → 996.0e12 | Through Hook Radar the trader gets the full 996.0e12. Through `PoolSwapTest` the same trade pays 816.7e12 vs 996.0e12 honest (−18%). The official quote is 816.7e12 too, so quote-vs-settle never sees it. |
| 3 | `BeforeSwapInputSkim` | returns a `beforeSwap` specified delta: only 82% of the input is swapped, the hook takes the rest in `afterSwap` | **no** | **1.8e14 of the input** (hook keeps it); output **1.79e14 below** an unskimmed pool | 816.9e12 → 816.9e12 | Does **not** revert. The Quoter runs the same `beforeSwap` delta, so the skim is priced into the quote and Protect passes. `minOut` from an independent reference does revert (`MinOutNotMet`); `minOut` from this pool's own quote does not. |
| 4 | `BlockParityHook` | skims only on odd `block.number` | **no** (either parity) | odd block: **1.79e14**; even block: **0** | odd: 816.7e12 → 816.7e12; even: 996.0e12 → 996.0e12 | The quote shares the block, so odd blocks quote and settle the skimmed amount. The tell exists only across blocks (quote the pool twice, or compare with an even block). |
| 5 | `TxOriginHook` | skims when `tx.origin` is on a victim list | **no** (victim) | **1.79e14** | 816.7e12 → 816.7e12 | The quote and the swap share `tx.origin`, so the victim's quote is skimmed too. A non-victim on an identical pool at the same state gets 996.0e12. |
| 6 | `GasLeftHook` | treats "plenty of gasleft" as the simulation; skims only below a hardcoded threshold | **yes, if calibrated** (Report records, Protect reverts) | calibrated: **0** (revert). Threshold too high: **1.79e14**. Too low: **0** (attack misfires) | calibrated: 996.0e12 → 816.7e12 | Knife-edge. With a 2,000,000 gas cap the quote runs above 1,740,000 and the swap at ~1,735,000: `T = 1.74M` caught it, `T = 1.73M` and `T = 1.75M` both missed. Too high a threshold makes the quote skim too → clean record plus theft. |

Test 6 detail: the same hook with `T = 10,000,000` and a 2M cap skims in both paths, so Hook Radar
records `cleanTrades = 1` while the public (default-gas) quote is 996.0e12 and the trader receives
816.7e12. With `T = 100,000` it never fires and takes nothing.

## What this says, plainly

- **The proof only sees output-side divergence.** It compares what the Quoter simulated with what the
  swap settled. Any rule that the Quoter also triggers is inside the quote, so it is invisible: an input
  skim, a block-parity rule, a `tx.origin` rule, and "skim everyone, including the Quoter" all produce
  `quoted == settled` and a clean record.
- **The sender check is the one reliable tell**, because the Quoter is the only thing about a quote that a
  real swap cannot imitate (it really is a different contract). The other environment values
  (`tx.origin`, `block.number`, `gasleft`) are shared by the quote and the swap.
- **"Clean" really does mean "clean through Hook Radar".** `RouterFriendlyHook` is the documented limit,
  but it is worse than it sounds: the hook can rob every other router *and* the official Quoter, so the
  quote the trader sees is already 18% low. Neither quote-vs-settle nor the record shows anything. A
  forensics replay of other routers, the hook's token balances, or the Swap event minus settled is needed.
- **Input-side skims are the most serious gap.** `docs/ARCHITECTURE.md` says a hook that cheats on the
  input side "makes the swap revert: no loss, but no record". That is not what happens: the swap settles
  normally, Protect passes, and the record says clean while 18% of the input never enters the pool.
  The only working defense found here is a `minOut` from a source other than this pool's quoter.
  (A pre-swap input take by the hook is legal v4 and the Quoter happily prices it.)
- **Rules the hook applies to everyone are indistinguishable from an honest fee.** The only difference is
  the size of the take, and the record has no reference for "what an unskimmed pool would pay".
- **Gasleft detection is real but brittle.** The quote runs earlier in the same transaction than the swap,
  so there is a gas gap of roughly 40–90k. A threshold inside that gap catches the dodge, but the gap moves
  with the router code, the trader's gas limit, storage warmth and whether the quote itself took tokens
  (which changes the later gasleft). An agent that pads its gas limit, or a router change, breaks it. It
  is still enough to beat a fixed-gas-limit agent, so it should be treated as a live evasion, not a
  theoretical one.
- **What would help, beyond `minOut`:** quote from a reference the hook cannot see through (independent
  market source, or a hook-less clone of the pool at the same state), compare quotes across senders /
  `tx.origin` / blocks, and keep the on-chain per-hook record for output-side skims only. Do not read
  `cleanTrades` as "safe": a hook can farm it by being honest to Hook Radar while robbing other routers.
