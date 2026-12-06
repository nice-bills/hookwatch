> This file has two parts: **Uniswap developer feedback** (first) and **Bloxchain Builder Feedback** (below the line).

# Uniswap developer feedback (Hook Radar, ETHGlobal Agentic Markets)

Draft, kept up to date during the build. Each item is something that cost us time.

## What worked well
- The v4 Quoter runs the pool's real hook code inside its simulation, so a quote already includes an honest hook's afterSwap fee. That one property is what makes Hook Radar's proof possible: at identical state, an honest hook's quote equals its payout exactly (our `ProofDefinition.t.sol`).
- `Deployers` and the test hooks in v4-core (`BaseTestHooks`) made a working hooked pool in a few lines.

## Friction
- **Docs URLs redirect to `llms.mdx` paths** (`/docs/protocols/v4/deployments` returns 303 to `/llms.mdx/...`). Fine for browsers, but tools that do not follow cross-host redirects stop there.
- **No first-class way to tell "the hook paid what it quoted".** The `Swap` event is emitted before `afterSwap` changes the amounts, so event amounts are not what the trader got. A disclosed-fee hook and a skimming hook look the same in the event. An optional event with the final post-hook delta would help indexers and agents a lot.
- **Routing excludes return-delta hooks until allowlisted**, which is safe, but there is no public, evidence-based path for a hook to earn its place. Hook Radar's clean-trade record is one attempt at that.
- **forge-std version mismatch:** the top-level `lib/forge-std` in older v4 template setups lacks `snapshotGasLastCall`, which v4-core's test routers use; we had to point at `lib/v4-core/lib/forge-std`.
- **`anvil --fork-transaction-hash` forks at the state after that transaction**, which is easy to get wrong when replaying a swap's pre-state.

---

# Bloxchain Builder Feedback (Bloxchain Protocol prize)

From building Hook Radar's governed trading agent on Bloxchain Protocol (`@bloxchain/contracts` 2.0.0, `@bloxchain/sdk` 2.0.2, official BasicFactory on Sepolia, catalog `createx-v1.1.0`), 6 Dec 2026.

## What we built
A BasicAccount holds the AI trading agent's tokens. There are three keys: the owner (a human), the agent and a broadcaster (relayer).
- Small swaps through Hook Radar-verified pools run at once: the agent signs a meta-tx and the broadcaster submits it.
- Bigger or unverified swaps are held behind the time-lock until the owner approves or cancels.
- Token transfers out, flagged hooks and over-cap swaps are rejected on chain.

Our policy contract (`HookRadarPolicy`) reads Hook Radar's on-chain hook records, so Bloxchain's guardrails and our hook checks enforce one rule set. Code: `governed/`, `contracts/src/governed/`. Live addresses and tx links: `governed/deployment.sepolia.json`.

## What worked well
- **The role model fits agents.** "The agent may sign but not submit, the relayer may submit but not decide" is the shape an AI agent wallet needs, and it took one batch to express.
- **Inner FAILED records are good for demos.** A meta-tx that the policy refuses still mines, and the reason is decodable on chain. "Rejected on chain" becomes something a judge can click on.
- **The meta-approve path is useful for human review.** The owner approves with a signature, which a web UI can collect, and the agent never holds approval power.
- **Docs.** `five-things-the-revert-will-teach-you.md` saved us real time.

## Friction (in the order we hit it)
1. **Mint simulation fails on public RPCs.** The Sepolia mint uses about 76.6M gas. Public RPC `eth_call`/`eth_estimateGas` caps (publicnode) make the simulation revert with `OperationFailed`, which reads like a contract bug. A sent tx with the catalog's 100M limit succeeds. It would help if the SDK said "simulation exceeded the RPC's gas cap; send with `sendWithGasLimit`" and defaulted to `simulationMode: "warn-only"` when the catalog declares a raised limit.
2. **The handler-half permission is easy to miss.** Granting `EXECUTE_TIME_DELAY_REQUEST` on the execution selector alone is not enough: the handler selector (`executeWithTimeLock`, `requestAndApproveExecution`) needs the matching action too, or every request reverts `NoPermission`. `flowReadiness` checks only the execution selector, so a setup can look ready and still fail. A readiness check covering both halves would catch this.
3. **Meta-tx nonces race with RPC lag.** Building several meta-txs back to back against a load-balanced RPC gave `InvalidNonce: 1 (expected 2)` because the read hit a node one block behind. A helper that waits for the account nonce to advance after each receipt (or takes an explicit nonce) would remove the retries.
4. **Re-reading the wiring.** The owner-side snapshot did not see some custom-role grants that `getActiveRolePermissions` read from another path did show, so our idempotent setup tried to re-create an existing role and got `ResourceAlreadyExists`. One documented "dump everything this account allows" read would make idempotent setup scripts straightforward.
5. **Time-lock minimum.** BasicAccount's minimum delay is 1 day. Fine for treasuries, but agent demos and tests want minutes. A testnet-only lower bound or a documented test template would help. The meta-approve path works around it, which is correct but surprising the first time.

## Wishlist
- A small "agent wallet" recipe in the docs: agent role, relayer role, one whitelisted contract, one held path.
- An argument-level guard hook (for example "amount ≤ X"), so simple policies don't need a separate policy contract. We wrote one because the rule depends on our own on-chain data anyway.
