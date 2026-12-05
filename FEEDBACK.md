# Uniswap developer feedback (Hook Watch, ETHGlobal Agentic Markets)

Draft, kept up to date during the build. Each item is something that cost us time.

## What worked well
- The v4 Quoter runs the pool's real hook code inside its simulation, so a quote already includes an honest hook's afterSwap fee. That one property is what makes Hook Watch's proof possible: at identical state, an honest hook's quote equals its payout exactly (our `ProofDefinition.t.sol`).
- `Deployers` and the test hooks in v4-core (`BaseTestHooks`) made a working hooked pool in a few lines.

## Friction
- **Docs URLs redirect to `llms.mdx` paths** (`/docs/protocols/v4/deployments` returns 303 to `/llms.mdx/...`). Fine for browsers, but tools that do not follow cross-host redirects stop there.
- **No first-class way to tell "the hook paid what it quoted".** The `Swap` event is emitted before `afterSwap` changes the amounts, so event amounts are not what the trader got. A disclosed-fee hook and a skimming hook look the same in the event. An optional event with the final post-hook delta would help indexers and agents a lot.
- **Routing excludes return-delta hooks until allowlisted**, which is safe, but there is no public, evidence-based path for a hook to earn its place. Hook Watch's clean-trade record is one attempt at that.
- **forge-std version mismatch:** the top-level `lib/forge-std` in older v4 template setups lacks `snapshotGasLastCall`, which v4-core's test routers use; we had to point at `lib/v4-core/lib/forge-std`.
- **`anvil --fork-transaction-hash` forks at the state after that transaction**, which is easy to get wrong when replaying a swap's pre-state.
