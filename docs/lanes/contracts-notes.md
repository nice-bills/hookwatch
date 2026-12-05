# Lane: contracts — notes

Owner paths implemented: `contracts/src/HookWatch.sol`, `contracts/test/HookWatch.t.sol`.
`contracts/test/mocks/` was not needed (hooks come from the frozen `contracts/src/TakeHooks.sol`).

## Acceptance (passing)

```
export PATH="$HOME/.foundry/bin:$PATH"
cd <repo root>
forge test --match-path 'contracts/test/HookWatch.t.sol' --out out-contracts --cache-path cache-contracts
forge test --match-path 'contracts/test/ProofDefinition.t.sol' --out out-contracts --cache-path cache-contracts
```

HookWatch suite: 9 passed (2 fuzz tests, 257 runs each). ProofDefinition: 2 passed.

## What works

`guardedSwap` implements the frozen `IHookWatch` with the constructor unchanged:

1. Quotes with the canonical `Quoter.quoteExactInputSingle` **before** `manager.unlock`, inside
   `try/catch`; any quote revert becomes `QuoteFailed()`.
2. Pulls the exact input from `msg.sender` (ERC20 `transferFrom`; approve this contract first).
3. Swaps through `manager.unlock` + `unlockCallback` (only the PoolManager may call the callback,
   otherwise `NotPoolManager()`). Inside the callback it settles the input (`sync` + transfer +
   `settle` via `CurrencySettler`), takes the output to this contract, then forwards it to the trader.
4. `settled` is the output amount from the `BalanceDelta` returned by `manager.swap` — never a token
   balance delta, so fee-on-transfer output tokens cannot fake a shortfall. `settled >= quoted` is
   clean (`cleanTrades++`); `settled < quoted` is a shortfall.
   - Report mode: pushes a `ShortfallProof`, increments `shortfalls`, updates `worstGapBps` and
     `lastShortfallBlock`, emits `ShortfallRecorded`.
   - Protect mode: reverts `Shortfall(hook, quoted, settled)`; the whole tx rolls back, so no record,
     no `hooksSeen` entry, no token movement.
5. Enforces `minOut` (`MinOutNotMet`) after the swap and emits `GuardedSwap`.

Views: `record`, `isFlagged`, `proof`, `proofCount`, `hooksSeen` all work and are covered by tests.

Test coverage (real v4-periphery `Quoter` in `setUp`, hooks at flag addresses via `deployCodeTo`):
no-hook pool clean; `DisclosedFeeHook` clean (quote already contains the honest fee);
`QuoteDodgingHook` Report records a proof whose `quoted`/`settled`/`gapBps` match the 18% skim and
flags the hook; Protect reverts and leaves no record; `minOut`; `unlockCallback` access control;
`record`/`proof`/`hooksSeen`; two hooks tracked independently; fuzzed `amountIn`.

## Decisions / limits

- Exact-input only (the entry point takes `amountIn`; the swap uses `amountSpecified = -amountIn`).
  The frozen `ExactInputOnly` error is unused: `amountIn == 0` is rejected by the quote path
  (`QuoteFailed`) rather than by a dedicated check.
- The zero address is not a hook: a pool with `hooks == address(0)` swaps and reports clean but is not
  added to `hooksSeen` and has no `HookRecord`. This keeps `hooksSeen` useful for the ENS keeper.
- Native **input** is unsupported (`NativeInputUnsupported`): `guardedSwap` is not payable, so there
  is no way to receive ETH. Native **output** is handled (the contract has `receive()` and sends ETH
  to the trader) but is not exercised by the tests.
- A hostile hook that takes more than the entire output makes the router's output delta negative; the
  router cannot take a negative amount, so `unlock` reverts with `CurrencyNotSettled` and no proof is
  recorded for that swap. The planted 18% hook is well inside the safe range.
- Only `afterSwap`-style hooks are exercised; hooks returning deltas in other phases are out of scope
  for this lane.
- `proof(id)` reverts for an out-of-range id (no custom error); counters are `uint64` per the frozen
  struct.
