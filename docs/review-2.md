# Hook Radar: confirming review, round 2

Reviewer: review sub-agent (read only, except this file). Date: 2026-12-05. Checks the fixes in `ef49001..HEAD` (a4b34ae, 2e669c3, 27db25c, 2b51601, 3457816) against `docs/review-1.md`.

## Tests

- `forge test --out out-review2 --cache-path cache-review2`: **15 passed, 0 failed** (includes the new `Reentrancy.t.sol`, 2 tests).
- `agents/ bun test`: **42 pass, 0 fail**.
- `forensics/ bun test`: **39 pass, 0 fail** (`node_modules` now present).
- `ens/ bun test`: **29 pass, 0 fail** on two later runs. The first run showed **15 tests, 1 fail** in 1.9 s (the anvil-backed file did not set up); output was not captured, cause unknown. See N5.
- `./scripts/e2e.sh`: **E2E OK, exit 0** (deploy, canary makes proof #0, trader refuses the quote-dodging hook, ENS setup uses the real Hook Radar router from `HOOKWATCH_ADDRESS`, keeper writes `lastProof=` empty for the clean hook and `0` for the flagged one, lookup by name works, trader then reports source `ens+onchain`). The run left `deployments/11155111.json` byte-identical (pinned fork block).

## Per finding

| ID | Verdict | Where |
|---|---|---|
| H1 | fixed | `contracts/src/HookWatch.sol:76-81` (pull, then quote, then unlock), `:40-57` transient `nonReentrant`; tests `contracts/test/Reentrancy.t.sol:114,124` |
| H2 | fixed | `agents/src/ens.ts` (name derived like `ens/src/names.ts`, Sepolia chain, explicit RPC, warns on failure); `agents/src/demo.ts:72-108`; fixture aligned; `agents/src/lookup.ts:27-32` |
| H3 | partly (see N2, N8) | `ens/src/setup.ts:154-167,347-357` reads `HOOKWATCH_ADDRESS` or `deployments/11155111.json`; `scripts/e2e.sh` step 3-4 runs keeper against the real router |
| M1 | fixed | `agents/src/viemChain.ts:173-195` (quoted/settled/clean from `GuardedSwap`, proofId only from `ShortfallRecorded`, throws if no event); `agents/src/agentA.ts:55-69`; `agentB.ts` swap log uses `result.clean` |
| M2 | partly: code fixed, README part not done (no README exists) | `agents/src/agentB.ts:157-166` (per-candidate try/catch), `:196-214` (guard quote revert falls through to next pool); stated in `docs/ARCHITECTURE.md` but no README exists |
| M3 | fixed | `ens/src/keeper.ts:150-202` (`getLogs` by indexed hook topic, null when none), `:265,272` writes `""`; `ens/src/records.ts:77-81,95` parses `""` as null; mock now emits the same event |
| M4 | partly | Unchanged hooks now cost zero writes (`ens/src/keeper.ts:283-297`, test checks keeper nonce unchanged). Not done: sync is still over all `hooksSeen` every run (reads grow without bound), and an attacker can still make the keeper pay one registration + one multicall per throwaway hook, and one rewrite per tiny swap (each swap changes `cleanTrades`, so the record "changed"). Only a cost issue on a paid network. |
| M5 | not fixed | `deployments/11155111.json` keeps its name; `e2e.sh:27` prints "local fork, not live Sepolia" but the file, `agents/src/config.ts:12` and `ens/src/setup.ts:60` still present it as the Sepolia deployment. Also see N2: the folder is not committed at all. |
| M6 | partly: code and docs fixed, README part not done | `ens/src/records.ts:31-32` `CLEAN_GUARANTEE` in both `agent-context` strings (`keeper.ts:121`, `setup.ts:111`); ranking no longer uses `cleanTrades` (`agentB.ts:82-93`); `docs/ARCHITECTURE.md:11-17`. No README yet, so "top half of the README" is still open. |
| M7 | partly: ARCHITECTURE.md fixed, README part not done | `docs/ARCHITECTURE.md:12-14` ("paid Hook Radar less than its own quote ... not proof of intent", per-router fees). No README. |
| L1 | fixed | renamed to `poolStateUnchanged` everywhere in `forensics/src` and tests; caveats in `forensics/NOTES.md:98-120` and a per-result note in `forensics/src/replay.ts:299-301` |
| L2 | fixed | `forensics/NOTES.md:14`; tests run. No root install script (optional). |
| L3 | fixed | `contracts/src/HookWatch.sol:111,240` use solmate `SafeTransferLib`. (No test with a no-return token, low risk.) |
| L4 | fixed | `agents/src/lookup.ts:27-32` exact `clean` / `flagged`, else no opinion |
| Info | partly: ARCHITECTURE.md and labels fixed, README part not done | `docs/ARCHITECTURE.md:15-16` (clean is not fair price; quote revert / input-side cheat gives no record); `lossAvoided` labelled estimate in `agentB.ts:28,59,371-373` and `demo.ts:193` |

## Known item: fallback explanation wording — confirmed, and slightly worse than described

`agents/src/llm.ts:105-109` (`deterministicExplanation`, used with `--no-llm` or when the LLM fails):
- "The choice came from on-chain Hook Radar records" is wrong when the flag came from ENS (`status.source` can be `ens`).
- New since the M2 fix: "It skipped X because Hook Radar has recorded a shortfall there" is also said for pools refused because **the quote reverted**, which have no recorded shortfall. That is a false accusation in the printed narration.
- Fix: pass each refused pool's reason (`refusalReason`) and source into `deterministicExplanation`, e.g. "skipped A (flagged, read from ENS), B (quote reverted)", and say "from Hook Radar records (on-chain or their ENS mirror)".

Seen live in the e2e log, step 6: source is `ens+onchain`, yet the narration says "The choice came from on-chain Hook Radar records".

## New issues from the fixes (most severe first)

**N1. Fallback narration falsely says a quote-reverting pool has a recorded shortfall** (medium). See above; `agents/src/llm.ts:107`, called from `agentB.ts:298` (chosen path) and `:259` (all-refused path). Confirmed by reading; the wording itself is visible in the e2e log. Same pools also print an "estimated loss avoided: 0" line (`agentB.ts:217-224` uses `worstGapBps` 0 and `amountOut` 0) — cosmetic; filter refused-by-revert pools out of `lossAvoided`.

**N2. `deployments/` is not committed, but ENS setup and an ENS test now depend on it** (medium; untracked folder confirmed with `git status`, the fresh-fork throw confirmed by reading only). `git status` shows `?? deployments/`. `ens/test/ens.test.ts:266-270` reads `deployments/11155111.json` and will fail on a clean checkout. And `ens/src/setup.ts` now silently prefers that file: on a fresh fork where the recorded HookWatch is not deployed, `expectContract` (`setup.ts:352`) throws instead of falling back to the mock, so `bun src/setup.ts` on its own fails unless you deploy first or pass `hookwatch: 'mock'`. Fix: commit the deployment file (renamed per M5), make the test skip when the file is absent, and say in `ens/NOTES.md` that setup needs a deployed router or `--mock`.

**N8. Running the ENS tests points the keeper back at the mock** (medium, confirmed by reading). `ens/test/ens.test.ts:39` calls `setupLocal({ hookwatch: 'mock' })` without `writeDeployment: false`, so it rewrites `ens/deployments.local.json` with the mock's address (and fresh resolver/registries). `loadDeployment` (`ens/src/keeper.ts:61-70`) then uses that file whenever `HOOKWATCH_ADDRESS` is unset, so a plain `bun src/keeper.ts` after `bun test` mirrors the mock again — the H3 problem. Fix: `writeDeployment: false` in the test (or a separate test file path).

**N9. Any quote error is labelled "quote reverted"** (low-medium, by reading). `agents/src/agentB.ts:163` and `:204` catch every error, so an RPC timeout or Trading API failure marks an honest pool "refused: quote reverted", and with N1 the fallback narration then claims a recorded shortfall. Fix: only treat a contract revert as a refusal; rethrow or mark "unavailable" for transport errors.

**N3. ENS RPC precedence differs from the chain RPC** (low, by reading). `agents/src/demo.ts:60` uses `--rpc` before `RPC_URL`, but `:102-106` uses `ENS_RPC_URL`, then `RPC_URL`, then `--rpc`. With `RPC_URL` set in the shell and `--rpc` on the command line, the chain reads one node and ENS another. Fix: same order (`ENS_RPC_URL ?? --rpc ?? RPC_URL`).

**N4. Trader no longer considers pools without a hook** (low, behaviour change, may be intended). `agents/src/demo.ts:163` passes `canaryPools` (hooked pools only) instead of `allPools`. If every hooked pool is refused, the trader refuses the trade even when a plain pool could fill it. Fine for the demo story; say it in `agents/NOTES.md` or keep the no-hook pool as a candidate.

**N4b. With `--no-ens` the refused line still prints an ENS name** (cosmetic). e2e step 2: `(onchain: 191339c5….hooks.hookwatch.eth)`, because names are now always derived (`demo.ts:75-78`) and `demo.ts:177-181` prints `status.ensName` whenever set. Print the name only when `source` includes `ens`.

**N5. One unexplained ENS test failure** (low). First of three runs: 15 tests, 1 fail, 1.9 s; output not captured. It is not the 45 s start timeout in `ens/src/anvil.ts:54` (too fast); possibly anvil exiting early (port or fork RPC). Next two runs: 29/29.

**N6. Keeper log scan defaults to block 0** (low). `ens/src/keeper.ts:133` `HOOKWATCH_FROM_BLOCK` defaults to 0, so a flagged hook with no matching log walks back to block 0 in 50k chunks (~245 `getLogs` calls at the pinned fork block 12,275,130). More realistic cost: `findLastProof` runs before the unchanged check (`keeper.ts:265` vs `:283`), so every keeper run re-scans back to each flagged hook's latest proof. Set the start from the deploy block, and compare cheaper fields first. (By reading.)

**N7. `findLastProof` can return null for a flagged hook** (info). On a fork whose proof is older than the node's history, `last-proof` becomes `""` while `status` is `flagged`. Correct ("unknown" rather than a wrong id), just worth knowing.

## Checked and fine

- H1: after the reorder, nothing outside PoolManager, the Quoter and the hook under test runs between quote and swap; token transfers in the callback come after `manager.swap`; the transient lock blocks nested `guardedSwap`, and is cleared at the end (any revert unwinds it).
- M1: `GuardedSwapResult` now carries `quoted`/`clean`; `DryChain` returns the same shape; `proofCount()` is still exposed (`viemChain.ts:122`) but no longer used to guess a proof id (only comments mention it).
- M3: `ShortfallRecorded` ABI in `ens/src/abis.ts` matches `IHookWatch.sol:37` (`PoolId` is `bytes32` on the wire); mock emits the same event.
- M4: the unchanged path reads `findTokenId` instead of registering, so no write; test asserts keeper nonce is unchanged.
