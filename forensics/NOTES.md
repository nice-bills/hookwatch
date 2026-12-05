# Forensics lane — notes

Status: **acceptance passes**. `bun test` is green (47 tests, no network), and
`bun src/scan.ts --chain base --blocks 2000` writes a real report at
`out/base-scan.json` and prints the summary.

Everything here uses free public RPCs and viem. No API keys, no paid RPCs, no
private keys.

## Commands

```bash
cd forensics                 # this folder (the one with package.json)
bun install                  # required: installs viem; a clean checkout has no node_modules and `bun test` fails without this
bun test                     # 47 offline tests

# Replay one swap from the public record (Base is the default chain):
bun src/replay.ts <txHash> --chain base [--rpc <url>] [--pool <poolId>]

# Scan recent Base v4 swaps, replay a sample, write out/base-scan.json:
bun src/scan.ts --chain base --blocks 2000 [--max 12] [--rpc <url>]
```

`replay` prints one JSON object. Amounts are decimal strings in token base
units (they do not fit safely in a JSON number). `scan` prints the summary to
stdout and writes the full result list to the JSON file.

## Real scan run (5 Dec 2026, 09:43 UTC)

`bun src/scan.ts --chain base --blocks 2000`

| item | value |
|---|---|
| RPC | `base-rpc.publicnode.com` |
| block range | 66,364,693 .. 66,366,692 (2,000 blocks, ~67 min) |
| v4 Swap events | 1,166 |
| unique pools | 221 |
| PoolKeys resolved | 197 (2 from Initialize in range, 127 from PositionManager, 68 from transaction calldata) |
| PoolKeys unresolved | 24 |
| pools whose hook has a swap-return-delta flag | 114 |
| **pools replayed ("hooks checked")** | **12** (8 distinct hook addresses) |
| **clean** | **6** |
| **shortfall** | **0** |
| **unknown** | **6** |
| `beforeSwapReturnsDelta` pools | 36 |
| `afterSwapReturnsDelta` pools | 112 |

All six clean results have `quoted == settled` exactly and
`poolStateUnchanged=true`. The sample is spread across the busiest and quietest
delta pools and capped by `--max 12`; 102 delta-hook pools were not sampled.
The sampler prefers the **first swap for each pool in its block**, because that
is the only swap whose pool state at `block-1` matches its pre-trade state. That
is a pool-level check only; read the caveats below before treating a result as
proof.

### Clean examples from the scan

| tx | pool | hook | flag bits | quoted = settled (base units) |
|---|---|---|---|---|
| `0x2ab95e9a774c80377ab7e9a922f9a5c2c3d7231d8216dcbb25a9617d3270e003` | `0x5848fffd...f36ce1` | `0xBDF93814...c6544` | `0x2544` | 684130803445623376 |
| `0x9cc43a24c9ec98b6c104c86deed398c84970fa04f0cba5a1333cc37b49dfa726` | `0xd5edcd14...75b2c6` | `0xBDF93814...c6544` | `0x2544` | 9604455544591679 |
| `0x85ce5624903a833f70473d8a5a8678f345c853323ebf41877c3bd662b393b908` | `0xf5db5033...11b0e0` | `0xBDF93814...c6544` | `0x2544` | 684130859569532992 |
| `0x8ebd5f990c3a1cdf8c2027a9d79b98c43287b1f3ead2f03d7f1c70a60dcae881` | `0xe345e514...7179cc` | `0x9b6eC5fC...E8Ea8c4` | `0x28c4` | 12833666962110109373326122 |
| `0x9fa8435aa660387ec3370ec660680ae3988be4f4acb2b66a59724cb85896f47d` | `0x22e24188...8d8a01e` | `0xBDF93814...c6544` | `0x2544` | 854177837534444120 |
| `0x0609f67cddf868f7568f9ebb339a6af13f829e6553d237c4e3521e2392839d6d` | `0x24fb9e0c...017bcd4e` | `0x8A5ec57F...e580CC` | `0xcc` | 4568153344349100004629914 |

A hand-checked replay on a real flash-loan arb through an
`afterSwapReturnsDelta` hook, exact to the wei:

```bash
bun src/replay.ts 0xe4bdc83709a8b81449c8cce89964abc89dfa7a685df49315b23f0d1059b15283 \
  --chain base --pool 0xd8f0e90ba2c1437041a1a2e99fc723a608bd5638de173996566296fee1a08ea4
# caller paid 10,000,000 USDC, received 1,235,990 of the hook token
# V4Quoter at block-1 = 1,235,743; PoolManager transferred 1,235,743
# hookTakeFromEvent = 247 (the hook's own take, also present in the quote)
# gapVsQuote = 0, gapBps = 0, poolStateUnchanged = true, verdict = clean
```

This is the Hook Watch proof in miniature: the Quoter runs the real hook and
returns exactly what the pool paid, while the `Swap` event alone would show a
247-unit difference and look like a take.

### Why the 6 unknowns

- **3 were not the first pool event in their block** (`poolStateUnchanged=false`),
  e.g. `0x9b27b8ba...` (an earlier pool event preceded the first swap),
  `0xbe869625...` and `0x5241ce1c...`. `block-1` is not their pool's pre-trade
  state, so the gap is reported as information, not proof.
- **1 could not attribute settlement**: `0x90054b84...` had output-token
  transfers larger than its own `Swap` output (103,425,150 vs 62,713,941), so
  the over-count guard refused to attribute them (avoids a false accusation).
- **1 was native ETH output**: `0x11da1b99...` has no ETH `Transfer` log in a
  receipt, so `settled` is unobservable (`settled=null`).
- **1 had a zero/zero swap event**: `0x50f1b268...` emitted
  `amount0=0, amount1=0` (not a normal one-in/one-out swap), so direction and
  amounts are unknown.

## What `poolStateUnchanged` means, and what it does not

`poolStateUnchanged` is a **pool-level** check: the replay quotes at `block - 1`
and only trusts the comparison when no earlier `Swap`, `ModifyLiquidity` or
`Donate` for the same PoolId appears in the trade's block. Even then the result
is **information, not proof**:

1. **Hook storage may have changed earlier in the block.** Only PoolManager
   events for this pool are checked. Another pool sharing the same hook, or any
   other call into the hook, can change its storage (fee settings, oracle
   values, counters) before the trade; `block-1` does not see that.
2. **`block.timestamp` and `block.number` differ at `block-1`.** Time-based
   dynamic fees, oracle windows or block-number logic can quote a different
   price with no malicious intent.
3. **The real trade's `hookData` may be non-empty.** The quote always passes
   `hookData: "0x"`; a hook that reads it (allowlists, per-user data, custom
   accounting) can quote a different path or revert. The original `hookData` is
   not recoverable from the `Swap` event.

So a non-zero `gapVsQuote` here is a lead, not an accusation. Hook Watch's
on-chain `ShortfallProof` (quote and swap inside one transaction, same block,
same storage) remains the authority; every forensics result is labelled
"information, not proof".

## What works

- `Swap` event decoding, including the caller-delta sign convention. Verified
  against real Base receipts **and** the v4-core PoolManager tests:
  a positive amount is what the caller received, a negative amount is what the
  caller paid. So `amount0 > 0, amount1 < 0` means the caller received
  currency0 and paid currency1, i.e. `zeroForOne = false`. The real-receipt
  regression test in `test/real-fixture.test.ts` pins this.
- PoolId -> PoolKey in three ways: `PoolManager.Initialize` events, the swap
  transaction's calldata (keccak match, including the compact 4-word layout
  some routers use for native currency0), and `PositionManager.poolKeys`.
  `Initialize` is used for pools initialized inside the scanned range; older
  pools are resolved from PositionManager or calldata.
- Hook permission decoding from the low 14 bits of the hook address, matching
  `lib/v4-core/src/libraries/Hooks.sol` (`0x...2400` fixture included).
- Same-block pool-state check (`poolStateUnchanged`): a target swap is only
  compared with confidence when no earlier `Swap`, `ModifyLiquidity` or `Donate`
  for the same PoolId exists in its block. This does not cover hook storage,
  `block.timestamp` / `block.number` or `hookData`; see the caveats above.
- Settlement from ERC20 `Transfer` logs after the swap (and before the next
  swap of the same pool in the same transaction). It prefers the final user
  (`tx.from`) when the user received at least 90% of the router leg, otherwise
  the v4 swap sender; unrelated over-counts are refused.
- Quote comparison with a 0.1 bps rounding tolerance (`--tolerance-bps`).
- Offline unit tests with synthetic fixtures and a real Base receipt.

## What does not work, and limits

1. **Native ETH output is not measurable** from a public receipt. There is no
   ETH `Transfer` log and `trace_transaction` / `debug_traceTransaction` are
   disabled on every free Base RPC tried (`publicnode`, `mainnet.base.org`,
   `1rpc`). Such trades report `settled=null`, `verdict=unknown`.
2. **`https://mainnet.base.org` refuses `eth_getLogs`** with "request limit
   reached". The default Base RPC is therefore
   `https://base-rpc.publicnode.com`, a free public endpoint, with
   `mainnet.base.org` and `1rpc.io/base` as fallbacks.
3. **`publicnode` caps `eth_getLogs` ranges** and **ignores the second topic
   filter**: asking for `Initialize` with `topic1 = poolId` still returns every
   `Initialize` in the range. The code downloads Initialize logs by `topic0`
   and filters client-side. Full-history `getLogs` needs an archive token, so
   pools older than the scanned range without a PositionManager/calldata key
   stay unresolved (24 / 221 here).
4. **Busy pools mostly cannot be proven.** Any earlier `Swap`,
   `ModifyLiquidity` or `Donate` for the same pool in the same block makes
   `block-1` stale. Those results report the gap but `unknown`. The proof needs
   the trade to be the first pool event in its block; the sampler prefers such
   swaps but cannot guarantee it.
5. **Settlement is a receipt heuristic.** Multi-hop routes, split routes,
   aggregator fees, refunds, hook-paid bonuses and ERC-6909 claim-based takes
   can distort it. The over-count guard turns suspicious cases into `unknown`
   rather than a false shortfall. `hookTakeFromEvent` is information only.
6. **Exact-output swaps are not detected.** The event does not carry the
   `amountSpecified` sign. The replay always calls `quoteExactInputSingle` with
   the amount actually paid in, which is exact for exact-input swaps and may
   differ by rounding for exact-output swaps.
7. **`hookData` is always empty** in the quote. Hooks that require specific
   hookData may revert (→ unknown) or quote a different path. The original
   hookData is not recoverable from the `Swap` event.
8. **Old-block `eth_call` may fail** if the RPC does not serve archive state.
   Recent blocks worked on publicnode; old blocks may report `quoteError` and
   `unknown`.
9. **No shortfall was found in this sample.** That is a real result, not a
   filter: the scan only samples 12 of 114 delta-hook pools, and the Hook Watch
   contract remains the authority for a specific pool. "Clean" here means
   clean when swapped through this replay, with the hook code the Quoter ran; a
   hook could still behave honestly for the Quoter and badly for a different
   caller (the known limit in `docs/ARCHITECTURE.md`).

### Repeat run (09:44 UTC, current `out/base-scan.json`)

A second acceptance run on blocks 66,365,069 .. 66,367,068 (2,000 blocks)
found 1,142 swaps / 228 pools / 118 delta-hook pools, sampled 12:
**4 clean, 0 shortfall, 8 unknown**. `out/base-scan.json` is this run. The
numbers move with Base's 2-second block clock; both runs are real and the
verdict rules are identical. The 8 unknowns were 7 non-first-in-block trades
plus 1 native-ETH output (and one zero/zero Swap event in the earlier run).

## Addresses

Base and Sepolia addresses come from
<https://developers.uniswap.org/llms.mdx/docs/protocols/v4/deployments>
(checked 5 Dec 2026); the Sepolia values also match `config/sepolia.json`.
Base:

- PoolManager `0x498581ff718922c3f8e6a244956af099b2652b2b`
- V4Quoter `0xE1A6C5803e3c44368b171BD680c7D32dfc92CA47`
- PositionManager `0x7c5f5a4bbd8fd63184577525326123b519429bdc`

Sepolia values are in `src/chains.ts`.

## Files

- `src/replay.ts` — one-transaction replay CLI and `replayTransaction()`.
- `src/scan.ts` — scan/sample/summarize CLI.
- `src/decode.ts` — pure decoding, direction, settlement, quote math.
- `src/poolKey.ts` — PoolKey recovery.
- `src/chains.ts` — deployments and public RPCs.
- `src/abi.ts` — ABI fragments.
- `src/client.ts` — public-RPC client, retries, pacing.
- `test/*.test.ts` — 47 offline tests (including the real-receipt regression).
- `test/fixtures/clean-swap-receipt.json` — the real Base receipt above.
- `out/base-scan.json` — latest real scan.

## Wide scan (5 Dec 2026)

A wider 75,000-block Base scan now lives in `src/scan-wide.ts` (rotating free RPCs,
`PositionManager` + calldata + `Initialize` history for keys, up to 5 swaps per hook,
2 re-checks per shortfall). It writes `out/base-scan-wide.json`; the published report is
`docs/base-scan.md`.

Headline from that run: **of 159 hooks with real trades, 4 settled worse than quoted,
74 settled clean, 81 could not be checked** (information, not proof). One of the four is a
0.3% pool-level hook take; the other three are fees applied after the pool paid the router.
The offline suite is now 47 tests.

```bash
cd forensics
bun src/scan-wide.ts --chain base --blocks 75000 --per-hook 5 --concurrency 4 \
  --max-calldata 500 --calldata-attempts 2 --history-workers 3 --pace 150 \
  --out out/base-scan-wide.json
```

