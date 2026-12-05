# Hook Radar: core review, round 1

Reviewer: review sub-agent (read only). Date: 2026-12-05. Branch `main` at `ef49001`.

Tests run:
- `forge test --out out-review --cache-path cache-review`: 13 passed, 0 failed (3 suites).
- `agents/ bun test`: 36 pass. `ens/ bun test`: 22 pass.
- `forensics/ bun test`: **could not run**: 3 fail with `Cannot find package 'viem'` (no `node_modules`). Installing would break the read-only rule, so forensics logic was reviewed by reading only.

Ranked most severe first.

---

## H1. Anyone can create a fake ShortfallProof against an honest hook (reentrancy between quote and swap)

- **File:** `contracts/src/HookWatch.sol:55-61` (`_quote` then `_pullInput` then `manager.unlock`).
- **What breaks:** the quote is taken, then `_pullInput` calls `transferFrom` on the input token, then the swap runs. The input token is whatever the caller put in `key.currency0/1`, so it can be an attacker's token. Its `transferFrom` can call `PoolManager.unlock` (nothing holds the lock yet) or call `guardedSwap` again, and swap in the same pool to move the price. The outer swap then runs at a different state from the quote, so `settled < quoted` and Report mode records a permanent `ShortfallProof` and `isFlagged == true` against the pool's hook.
- **Who gets hurt:** any honest hook that lets anyone create a pool with it (most generic fee/oracle hooks). The record is keyed by hook address only, not by pool, so one fake pool flags the hook everywhere, including through the ENS mirror and the trader agent. It also makes the central claim in `docs/ARCHITECTURE.md` ("that gap cannot be price movement or MEV, because the state is identical") false as written.
- **How sure:** found by reading, not by a test (this review may only create this file). Checked that nothing blocks it: `PoolManager.unlock` only reverts `AlreadyUnlocked` when already unlocked (`lib/v4-core/src/PoolManager.sol:104-105`), and at `_pullInput` HookWatch has not unlocked yet. Precondition: the target hook must accept pools with arbitrary tokens.
- **Fix:** pull the input **before** quoting (order: `_pullInput`, `_quote`, `unlock`). After that, nothing outside the PoolManager and the Quoter runs between quote and swap (the callback swaps first; token transfers in `settle`/`_send` happen after the swap). Add a test with a reentrant ERC20 that swaps the same pool inside `transferFrom` and assert the swap either reverts or records nothing. Optionally add a `nonReentrant` guard on `guardedSwap` as a second layer.

## H2. The agents never actually read ENS outside dry mode (off by default, fails silently)

- **Files:** `agents/src/demo.ts:71-110`, `agents/fixtures/deployments.example.json:25-32`, `config/sepolia.json` (no `ens.lookup`), `deployments/11155111.json` (no `ensName`).
- **What breaks:**
  1. `ensNames` is built only from `deployment.hooks[].ensName` or `config.ens.lookup`. The real deployment file has no `ensName` and the config has no `lookup`, so the map is empty and `createHookStatusLookup` skips ENS for every hook.
  2. Even if names were present, the live getter uses `chain: mainnet` (and `agents/NOTES.md:106` says "ENS name resolution needs a mainnet RPC", which is wrong: the names are on Sepolia ENSv2 / the fork) and `http(process.env.ENS_RPC_URL)`; with that env unset it queries Ethereum mainnet, where `hooks.hookwatch.eth` does not exist. Errors are swallowed (`catch { return null }`), so it silently falls back to on-chain.
  3. The fixture names (`disclosed-fee.hookwatch.eth`, `quote-dodging.hookwatch.eth`) do not match the ENS lane's scheme `<hook hex, no 0x>.hooks.hookwatch.eth` (`ens/src/names.ts`), and the fixture status strings (`"clean: 0.30% disclosed fee"`) are not what the keeper writes (`clean` / `flagged`).
- **Judge impact:** "agents check the hook's ENS name before routing" is only true in the dry-run fixture. An ENS judge who runs the live demo will see `trustSource: "onchain"` on every line.
- **Fix:** derive the name in the agent with the same helper as the ENS lane (`<lowercase hex>.${HOOKS_NAMESPACE}`), use a Sepolia (or the anvil fork) client with an explicit RPC (`ENS_RPC_URL` defaulting to the fork RPC), log when the ENS read fails instead of swallowing it, and align the fixture with the keeper's real values.

## H3. By default the ENS lane mirrors a mock, not the real Hook Radar

- **Files:** `ens/src/setup.ts:7-10, 287` (deploys `MockHookWatch`), `ens/deployments.local.json` (`hookwatch: 0xf375…`), `ens/src/keeper.ts:66`.
- **What breaks:** `setup.ts` deploys and seeds a `MockHookWatch`, and the keeper reads whatever `hookwatch` is in `deployments.local.json` unless `HOOKWATCH_ADDRESS` is set. So "ENS mirrors each hook's on-chain record" is only true when someone remembers that env var; the 22 passing ENS tests prove the mirror against the mock only.
- **Fix:** have the end-to-end demo script set `HOOKWATCH_ADDRESS` from `deployments/11155111.json` automatically (or have setup read it when present), and add one test that runs the keeper against the real `HookWatch` after a canary swap.

## M1. Canary's "clean / shortfall" verdict and proof id come from its own off-chain quote, not from the contract

- **File:** `agents/src/agentA.ts:463-479`.
- **What breaks:** `quoted` is a separate `eth_call` before the transaction; `clean = result.settled >= quoted` compares that to the executed swap. On a live chain any trade in between changes the state, so the canary can log a shortfall the contract did not record (the contract recorded clean). It then falls back to `proofId = proofCount() - 1`, which is some other swap's proof, and prints it as this swap's proof. Same pattern, logging only, in `agents/src/agentB.ts:281` (`clean: settled >= guardQuote`).
- **Fix:** read `quoted`, `settled` and `clean` from the `GuardedSwap` event in the receipt (it already parses it in `viemChain.ts:175`), and take `proofId` only from `ShortfallRecorded`; never guess `proofCount - 1`.

## M2. A hook that makes quotes revert is never flagged, and it breaks the trader for every pool

- **Files:** `contracts/src/HookWatch.sol:78-82`, `agents/src/agentB.ts:138-139`.
- **What breaks:** a hook can revert whenever `sender == quoter` (or `== HookWatch`). `guardedSwap` then reverts `QuoteFailed` with no record, so the hook stays "clean"/unseen forever. In the trader, `await opts.quote(...)` is not wrapped, so one such pool throws and aborts the whole decision, including the honest pools.
- **Fix:** in the trader, catch per-candidate quote failures and mark that pool "refused: quote reverted" (treat it as a red flag). In the README, say that a quote revert gives no verdict.

## M3. ENS `hookwatch.last-proof` is wrong in two cases (known one plus a second)

- **File:** `ens/src/keeper.ts:121-141, 203`.
- **What breaks:** (a) known: a clean hook gets `last-proof = 0`, which is a real proof id belonging to whichever hook was flagged first. (b) new: for a flagged hook whose latest proof is older than the last 500 proofs, `findLastProof` also returns `0`, so a flagged hook can point at another hook's proof.
- **Fix:** write `""` (or `none`) when there is no proof, and find the latest id with `getLogs` on `ShortfallRecorded` filtered by the indexed `hook` topic instead of scanning back 500 ids. Update `records.ts` `textsToStatus` so an empty value parses as "no proof" rather than `0`.

## M4. Keeper cost grows with every hook anyone swaps through, and rewrites unchanged records

- **File:** `ens/src/keeper.ts:225-237` with `contracts/src/HookWatch.sol:174-179`.
- **What breaks:** `hooksSeen` grows by one for every distinct hook anyone routes a guarded swap through (anyone can deploy throwaway hooks for the price of a tiny swap). `syncAll` registers a subname and writes six text records for every hook on every run, changed or not. On a real network the keeper pays gas for attacker-made hooks, and runs get slower without bound. Fine on anvil; a problem the moment the keeper runs on Sepolia/mainnet.
- **Fix:** skip hooks whose on-chain record equals the last synced values (read current texts or keep a local cache), and only sync hooks that appear in new `GuardedSwap` events since the last run.

## M5. `deployments/11155111.json` describes a local anvil fork but looks like a live Sepolia deployment

- **Files:** `deployments/11155111.json`, `docs/lanes/deploy-notes.md` ("demo record, not a live Sepolia deployment").
- **What breaks:** the file is named and keyed `chainId: 11155111` but its addresses only exist on a throwaway fork. If the README or submission links them as "deployed on Sepolia", a judge opening Etherscan finds nothing.
- **Fix:** either broadcast to real Sepolia (needs the user's go-ahead and a testnet-only key, Rule 0) or rename to `deployments/anvil-fork-11155111.json` and say "local fork" wherever these addresses appear.

## M6. "clean" means "clean when swapped through Hook Radar" — this is not written anywhere a user or agent will see it

- **Files:** no `README.md` exists yet; `ens/src/keeper.ts:102-118` (`agent-context` text); `ens/src/records.ts:41-50`.
- **What breaks:** a hook can see `sender == HookWatch` in its callbacks and behave honestly only toward the router. Then Hook Radar records clean trades, the ENS name says `clean`, and the `agent-context` record tells other agents to route based on it, while the same hook can still skim trades from every other router. Also, anyone can inflate `cleanTrades` cheaply with tiny Report-mode swaps, and the trader ranks pools by `cleanTrades` above price (`agentB.ts:76`). The limit is only in `docs/ARCHITECTURE.md`.
- **Fix:** put the limit in the README (top half, not the footer) and in both `agent-context` strings: "clean = paid what the Quoter promised on trades through Hook Radar. A hook can treat other routers differently; route through Hook Radar in Protect mode to get the guarantee." Treat `cleanTrades` as "seen", not as a trust score, or drop it from ranking ahead of price.

## M7. Honest hooks that treat routers differently get falsely flagged (the known limit, in reverse)

- **Files:** `contracts/src/HookWatch.sol:102-113`; compare `afterSwap(address sender, …)` in `contracts/src/TakeHooks.sol`.
- **What breaks:** the quote runs with `sender = Quoter`, the real swap with `sender = HookWatch`. A hook with a router allowlist, a per-router fee, or a discount for the Quoter/aggregators (all legitimate designs) gives `settled < quoted` with no malice, and Report mode records a permanent flag. So "settled < quoted means the hook took more than it disclosed" is too strong: it means "the hook paid HookWatch less than it quoted to the Quoter".
- **Fix:** word the proof as "paid less than its own quote, at identical state" (still damning for a quote, but not proof of intent), mention sender-dependent fees in the README, and consider a per-hook dispute/explanation note in the ENS record.

## L1. Forensics "stateIdentical" is weaker than the name says

- **File:** `forensics/src/replay.ts:260-292` (quote at `block - 1`, `hookData: "0x"`).
- **What breaks:** "first pool event in the block" does not mean identical state: the hook's own storage may have changed earlier in the block (other pools sharing the hook, oracle updates), `block.timestamp`/`number` differ at `block - 1` (time-based dynamic fees), and the real trade's `hookData` may not be empty. A non-zero gap from these is reported as a hook gap.
- **Fix:** rename to `poolStateUnchanged`, list these caveats in `forensics/NOTES.md`, and keep forensics results labelled "information, not proof" (the notes mostly already do).

## L2. `forensics` tests do not run from a clean checkout

- **File:** `forensics/package.json`.
- **What breaks:** no `node_modules`, so `bun test` fails with `Cannot find package 'viem'`.
- **Fix:** run `bun install` in `forensics/` and note it in `forensics/NOTES.md`; consider a root script that installs all three TS lanes.

## L3. Input tokens that return no bool (USDT-style) always revert

- **File:** `contracts/src/HookWatch.sol:88, 218`.
- **What breaks:** `IERC20Minimal.transferFrom/transfer` expect a `bool` return; non-standard tokens revert. Demo tokens are fine.
- **Fix:** use a safe-transfer helper (solmate `SafeTransferLib` is in `lib/`), or state "standard ERC20 only".

## L4. ENS status parsing in the agent is a loose regex

- **File:** `agents/src/lookup.ts:366-372`.
- **What breaks:** any text containing "short", "bad", "flag" counts as flagged; any text containing "ok"/"safe" counts as clean. The keeper only ever writes `clean` or `flagged`.
- **Fix:** exact match on `clean` / `flagged`, anything else = no opinion.

## Info (no fix needed, but say it honestly)

- `clean` does not mean "fair price": a hook could overcharge in both the in-transaction quote and the swap (for example only for certain `tx.origin`s). The real price guard is `minOut`; the trader sets it from `min(decision quote, separate on-chain quote) * (1 - 0.5%)`, which is correct. Worth one README line.
- Input-side cheating (via `beforeSwap` deltas) or a hook taking more than the whole output makes the swap revert (`CurrencyNotSettled`) rather than produce a proof. Safe for the trader, but no record is made. Already in `contracts-notes.md`; repeat in the README.
- `lossAvoided` in the trader is an estimate (`quote * worstGapBps`), not money actually saved. Label it "estimated" in the UI/log.
- `ExactInputOnly` error in the frozen interface is unused (amountIn = 0 surfaces as `QuoteFailed`). Harmless.

## Checked and fine

- `unlockCallback` access control (`msg.sender == manager`), and a reentrant output-token / ETH receiver cannot re-enter `unlock` (PoolManager reverts `AlreadyUnlocked`).
- `settled` is read from the swap `BalanceDelta`, so fee-on-transfer tokens cannot fake a shortfall; the Quoter (`lib/v4-periphery/src/lens/Quoter.sol`) uses the same price limits and reverts on partial fills, so the comparison is like-for-like.
- Protect mode reverts the whole transaction, so no record and no token movement.
- Deploy script (`Deploy.s.sol`, `HookMiner.sol`, `TestToken.sol`): config-driven addresses, chain-id and code-size checks, CREATE2 hook mining for flags `0x44`, pools seeded through the canonical helpers. No issues beyond M5. Small note: `HookMiner.find` skips addresses that already have code, so re-running on the same fork mines new hook addresses (deploy-notes says they "always reproduce"; true only on a fresh fork).
