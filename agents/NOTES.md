# Agents lane notes

Two trading agents for the Hook Watch demo, in TypeScript with viem and bun.
Everything is under `agents/` (this folder); nothing outside it was edited.

## Run it

```bash
cd agents
bun install          # already done; viem + bun types
bun test             # 36 tests, no network
bunx tsc --noEmit    # typecheck
bun src/demo.ts --dry
```

Acceptance (both verified on 5 Dec 2026): `bun test` -> 36 pass, 0 fail;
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
`HOOKWATCH_LLM_TIMEOUT_MS` (15000), `ENS_RPC_URL`, `HOOKWATCH_RUN_LOG`,
`ANVIL_PRIVATE_KEY`.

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
  settled. On a shortfall the JSON line carries `proofId` and `gapBps`, and it reads the
  proof back from the contract. In the fixture the planted pool is 18% short, proof #0.
- **Agent B, trader** (`src/agentB.ts`): reads each hook's status through the pluggable
  `lookupHookStatus` (ENS `hookwatch.status` text record when a name is configured,
  always with the on-chain record as fallback), refuses flagged hooks, prefers hooks
  with more clean trades, quotes, and swaps in `Mode.Protect` with `minOut` from the
  smaller of the decision quote and the pool's own on-chain quote. It reports
  `loss avoided = quoted output × worstGapBps / 10_000` per refused pool.
- **Trust lookup** (`src/lookup.ts`): if ENS says flagged, refuse; if ENS says clean but
  Hook Watch has an on-chain shortfall, still refuse (a clean text record cannot erase
  the proof). No ENS name or no getter falls back to on-chain only.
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
- **Tests** (`bun test`): 36 passing. Covers ABI encoding and pool ids, deployment shape
  tolerance, dry-chain clean/shortfall/protect/minOut paths, canary proof logging, trader
  refusal/ranking/protect-on-late-malice, ENS precedence, Trading API parsing/fallback,
  LLM key handling, no-thinking request and empty-content retry, the demo end-to-end via
  `--dry --no-llm`, and the local-RPC guard.

Demo story (`bun src/demo.ts --dry`): the canary pays 0.000999 hwETH in the planted pool
and gets 0.00081918 (18.00% short, proof #0); the trader refuses that pool via
`ens+onchain`, routes through the clean disclosed-fee hook, and reports 0.17982 hwETH
loss avoided (0.999 × 18.00%).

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
- ENS name resolution needs a mainnet RPC; pass `--no-ens` (or unset ENS names) to stay
  fully offline. ENS failures degrade to the on-chain record, never block the trade.
- Known product limit from the architecture: "clean" means clean when swapped through
  Hook Watch. A hook could still behave honestly for the router's address; that is the
  forensics lane's replay job.
