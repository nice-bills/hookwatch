# Agents lane notes

Two trading agents for the Hook Watch demo, in TypeScript with viem and bun.
Everything is under `agents/` (this folder); nothing outside it was edited.

## Run it

```bash
cd agents
bun install          # already done; viem + bun types
bun test             # 42 tests, no network
bunx tsc --noEmit    # typecheck
bun src/demo.ts --dry
```

Acceptance (both verified on 5 Dec 2026): `bun test` -> 42 pass, 0 fail;
`bun src/demo.ts --dry` -> exit 0 with the canary proof and the trader's refusal.

`--dry` runs both agents against `fixtures/deployments.example.json` and appends one
JSON line per action to `out/run.jsonl` (the file is truncated at the start of each
demo run so it always holds one story).

Real local run (needs the deploy lane's `deployments/11155111.json` and anvil):

```bash
~/.foundry/bin/anvil --fork-url <sepolia rpc> --port 8547
RPC_URL=http://127.0.0.1:8547 bun src/demo.ts
```

The real client refuses any non-local RPC, so this lane cannot touch Sepolia or a
funded key. `ANVIL_PRIVATE_KEY` is optional (anvil key #0 is the default).

Options: `--fixture <path>`, `--deployment <path>`, `--amount 1`, `--token-in`,
`--token-out`, `--rpc`, `--log`, `--append`, `--no-llm`, `--no-ens`.

Environment: `UNISWAP_API_KEY` (Trading API quote), `HOOKWATCH_SLIPPAGE_BPS` (50),
`HOOKWATCH_LLM_TIMEOUT_MS` (15000), `HOOKWATCH_RUN_LOG`, `ANVIL_PRIVATE_KEY`,
`HOOKWATCH_ENS_NAMESPACE` (default `hooks.hookwatch.eth`), and `ENS_RPC_URL`
(ENS text reads; defaults to `RPC_URL`, i.e. the anvil fork, never mainnet).

## What works

- **Deployment loading** (`src/config.ts`): reads `deployments/11155111.json`, or the
  fixture until that exists. Tolerates the deploy lane's likely shapes: tokens as a
  symbol map or array, hooks as a map/array, and pools with a flat PoolKey or a nested
  `key`/`poolKey`. Computes the v4 PoolId when it is missing and checks it when present.
- **ABI** (`src/abi.ts`): the frozen `IHookWatch` interface as a viem const ABI,
  including both events and all four errors, plus `Mode`, ERC20, V4Quoter, and
  `computePoolId`.
- **Agent A, canary** (`src/agentA.ts`): approves and swaps a small amount through every
  pool it is given using `guardedSwap(..., Mode.Report, ...)`, then logs quoted vs
  settled. `quoted`, `settled` and `clean` all come from the `GuardedSwap` event in the
  receipt (no separate off-chain quote), and `proofId` comes only from
  `ShortfallRecorded` (never `proofCount() - 1`). On a shortfall the JSON line carries
  `proofId` and `gapBps`, and it reads the proof back from the contract. In the fixture
  the planted pool is 18% short, proof #0.
- **Agent B, trader** (`src/agentB.ts`): reads each hook's status through the pluggable
  `lookupHookStatus` (ENS `hookwatch.status` text record when a name is configured,
  always with the on-chain record as fallback), refuses flagged hooks and pools whose
  quote reverted (`refused: quote reverted`, decision continues with the others),
  picks the best quote among the rest (clean-trade count is "seen", not a ranking
  signal), and swaps in `Mode.Protect` with `minOut` from the smaller of the decision
  quote and the pool's own on-chain quote. The swap verdict (`quoted`/`clean`) comes
  from the receipt event. It reports an **estimated** loss avoided =
  quoted output × worstGapBps / 10_000 per refused pool; that is an estimate, not money
  actually saved.
- **Trust lookup** (`src/lookup.ts`): if ENS says flagged, refuse; if ENS says clean but
  Hook Watch has an on-chain shortfall, still refuse (a clean text record cannot erase
  the proof). `hookwatch.status` is matched exactly (`clean` / `flagged`); any other
  text is "no opinion" and the on-chain record decides. No ENS name or no getter falls
  back to on-chain only.
- **ENS names + reads** (`src/ens.ts`): every hook's name is derived locally, exactly
  like `ens/src/names.ts`: `<lowercase hook hex, no 0x>.${HOOKWATCH_ENS_NAMESPACE}`,
  default `hooks.hookwatch.eth`. Reads go through the Sepolia Universal Resolver on
  chain id 11155111 with `ENS_RPC_URL` (default `RPC_URL`, the anvil fork of Sepolia) —
  never Ethereum mainnet. A failed read logs one warning line and returns null, so the
  on-chain record is used instead of failing silently.
- **Quotes** (`src/quote.ts`): Uniswap Trading API `POST /quote` at
  `config/sepolia.json`'s `uniswap.tradingApi` when `UNISWAP_API_KEY` is set, with an
  automatic on-chain V4Quoter fallback; without a key it never touches the network.
- **Narration** (`src/llm.ts`): OpenAI-compatible call to
  `https://lighthouse.dphn.ai/run/text-v/v1`, model `deepseek-ai/DeepSeek-V4.1-Flash`,
  key read at runtime from `~/.config/dphn/key` (never logged or copied). The model is a
  reasoner, so the request asks for no reasoning (`reasoning_effort: "none"`) and retries
  once with a larger token budget if the server returns an empty message. If the key is
  missing or the call fails, a deterministic plain-English explanation is used. The code
  always decides; the model only narrates.
- **Dry chain** (`src/dry.ts`): fixture-backed stand-in for HookWatch + the pool manager.
  Tracks balances, approvals, clean trades, shortfalls, worst gap, proofs, and
  block numbers, so the canary's report really is what the trader sees. `Protect` reverts
  with `ShortfallError` and records nothing, like the contract.
- **Logging** (`src/log.ts`): one JSON object per action to stdout and appended to
  `out/run.jsonl`; bigints serialize as decimal strings. Each record has `ts`, `agent`,
  `action` and action fields.
- **Tests** (`bun test`): 42 passing. Covers ABI encoding and pool ids, deployment shape
  tolerance, dry-chain clean/shortfall/protect/minOut paths, canary proof logging and
  receipt-only verdicts (no off-chain quote, no guessed proof id), trader
  refusal/price-first ranking/quote-revert/protect-on-late-malice, exact ENS status
  matching, ENS name derivation and namespace override, Trading API parsing/fallback,
  LLM key handling, no-thinking request and empty-content retry, the demo end-to-end via
  `--dry --no-llm`, and the local-RPC guard.

Demo story (`bun src/demo.ts --dry`): the canary pays 0.000999 hwETH in the planted pool
and gets 0.00081918 (18.00% short, proof #0); the trader refuses that pool via
`ens+onchain`, routes through the clean disclosed-fee hook, and reports an estimated
0.17982 hwETH loss avoided (0.999 × 18.00%). The demo trader only considers hook-backed
pools; the no-hook pool is shown but has no trust question to answer.

## What does not work yet / limits

- The real viem client (`src/viemChain.ts`) is written, type-checked, and guarded to
  local RPCs, but has not run end to end because `contracts/src/HookWatch.sol` is still
  the skeleton and no deployment exists yet. It will be exercised once the contracts and
  deploy lanes land; nothing in the agent decision logic differs between dry and viem
  clients.
- The Trading API path is tested with stubbed fetch only. No key was used and no credits
  were spent; a real quote is attempted automatically when `UNISWAP_API_KEY` is present.
- The LLM call is attempted by the demo and was verified against the live endpoint
  with the runtime key: `run.jsonl` records `explanationSource: "llm"`. If the endpoint
  is unreachable or the key file is absent, a deterministic narration is used and the
  source reads `"fallback"`.
- `DryChain` models only each pool's default direction exactly; the reverse direction
  uses an inverse rate. The demo and tests use token0 -> token1, which matches the deploy
  lane's pools.
- ENS resolution is a Sepolia read (`ENS_RPC_URL`, default `RPC_URL`/the anvil fork),
  never a mainnet read: the names live on Sepolia ENSv2 (`config/sepolia.json` has the
  Universal Resolver). Pass `--no-ens` to stay fully offline. ENS failures log one
  warning and degrade to the on-chain record; they never block the trade.
- Known product limit from the architecture: "clean" means clean when swapped through
  Hook Watch. A hook could still behave honestly for the router's address, and a pool
  that reverts every quote gets no verdict at all. That is the forensics lane's replay
  job.

## Review 1 fixes (agents lane)

Summary of the changes made for H2, M1, M2, M6 (ranking), L4 and the loss estimate note:

- **H2, ENS read path.** New `src/ens.ts` derives every hook name with the ENS lane's
  exact scheme (`<lowercase hook hex, no 0x>.${HOOKWATCH_ENS_NAMESPACE}`, default
  `hooks.hookwatch.eth`) and reads `hookwatch.status` through the Sepolia Universal
  Resolver on chain id 11155111. RPC is `ENS_RPC_URL`, defaulting to `RPC_URL` (the anvil
  fork), never mainnet. Failed reads log one warning line instead of disappearing.
  `demo.ts` derives names for all hooks, so the live demo no longer needs `ensName` in
  the deployment file. The old "needs a mainnet RPC" note is corrected above.
- **H2, fixture.** `fixtures/deployments.example.json` uses the real subnames
  (`3000...0002.hooks.hookwatch.eth`, `3000...0003.hooks.hookwatch.eth`) and the keeper's
  exact status values (`clean`, `flagged`); tests were updated to match.
- **M1, receipt-sourced verdicts.** `GuardedSwapResult` now carries `quoted`, `settled`
  and `clean` from the `GuardedSwap` event (`viemChain.ts` fails loudly if the event is
  missing). `agentA.ts` no longer takes a separate quote and no longer guesses
  `proofCount() - 1`; the canary proof id comes only from `ShortfallRecorded`.
  `agentB.ts` logs the receipt's verdict too.
- **M2, quote reverts.** Each candidate quote is wrapped in try/catch. A revert marks
  that pool `refused: quote reverted` (a red flag) and the trader continues with the
  rest; the on-chain guard quote before the swap is caught the same way, so the
  next-best candidate is tried instead of aborting. If every candidate fails, the
  trade is refused with that reason.
- **M6, ranking.** `compareCandidates` no longer uses `cleanTrades`: flagged (and
  reverted-quote) pools are last/refused, then the best quote wins; `worstGapBps` only
  breaks equal quotes. `cleanTrades` remains visible as "seen".
- **L4, exact ENS status.** `parseEnsStatus` accepts only exact `clean` / `flagged`
  (case/whitespace tolerant); any other text is no opinion, so the on-chain record
  decides.
- **Estimate label.** `lossAvoided` is now labelled estimated in the console
  (`estimated loss avoided ... estimate, not money saved`), in the JSONL action
  (`loss_avoided_estimate`, `estimated: true`, explanatory `note`), and in the demo
  summary (`lossAvoidedEstimate`).

Acceptance re-run after these changes: `bun test` -> 42 pass, 0 fail;
`bun src/demo.ts --dry` -> exit 0.

## Review 2 fixes (agents lane)

Summary of N1, N9, N3, N4 and N4b in `docs/review-2.md`:

- **N1, honest fallback narration.** `deterministicExplanation` now takes each refused
  pool's real reason and source. A flagged pool is described as
  `(flagged: settled below quote, source: ens|onchain|ens+onchain)`; a pool refused
  because its quote reverted is described only as `(quote reverted)`. The sentence about
  where the verdict came from says "ENS + on-chain records" whenever a source includes
  ENS. Pools refused by a reverted quote are excluded from `lossAvoided`, so no
  `estimated loss avoided: 0` lines are printed for them.
- **N9, revert vs unavailable.** `isContractRevert` (`src/util.ts`) counts only a viem
  `ContractFunctionRevertedError`, a `ContractFunctionExecutionError` whose cause is a
  revert, or the dry-chain `execution reverted` equivalent. Transport, timeout and API
  errors mark the pool `unavailable`: it is skipped (logged `candidate_unavailable`),
  never called `refused: quote reverted`, and the narration says "unavailable" rather
  than claiming a shortfall. The guard quote before the swap follows the same rule.
- **N3, ENS RPC order.** `demo.ts` now uses `ENS_RPC_URL ?? --rpc ?? RPC_URL`, the same
  precedence as the chain RPC, so a shell `RPC_URL` cannot silently point ENS and the
  chain at different nodes.
- **N4, no-hook pool is a candidate.** The trader receives every matching pool
  (`allPools`), not only the canary's hooked pools. If every hooked pool is refused, a
  plain pool can still fill the trade. The canary still probes only hooked pools.
  With the fixture this means the demo routes through the no-hook pool (best quote).
- **N4b, ENS name only when ENS was used.** The refused line prints
  `source: ensName` only when `source` includes `ens`; with `--no-ens` it shows just
  `(onchain)`.

Tests added/updated for N1 (`llm.test.ts`: per-reason wording, ENS wording, unavailable
narration), N9 (`trader.test.ts`: transport error is unavailable, not refused, and adds
no loss estimate) and N4 (`demo.test.ts`: the no-hook pool is routed). Acceptance after
these changes: `bun test` -> 46 pass, 0 fail; `bun src/demo.ts --dry` -> exit 0;
`bunx tsc --noEmit` -> clean.
