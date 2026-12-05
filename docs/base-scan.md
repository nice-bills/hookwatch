# Base hook scan — 75,000 blocks

**Of 159 hooks with real trades on Base, 0 made the pool itself pay less than quoted, 72 settled clean at pool level, 87 could not be checked.**

That is the number this scan can defend from the public record. It is **information, not proof**:
every result comes from replaying a real trade against `V4Quoter` at block-1, not from the
on-chain `ShortfallProof`. A payout above the quote by more than the 0.1 bps tolerance is
counted as **could not be checked** ("quote did not reproduce"), not clean.

- Window: Base blocks **66,330,001 .. 66,405,000** (75,000 blocks)
- Raw results: [`forensics/out/base-scan-wide.json`](../forensics/out/base-scan-wide.json)
- Free public RPCs only. No API keys, no paid endpoints, no transactions.

## Two levels

- **Pool level** (the headline): what the `PoolManager` itself paid, meaning its output-token
  outflow in the swap's window, minus any transfer to the
  pool's own hook (or to an address the hook forwards that take to). A transfer to a
  third-party fee address requested by the caller, router, aggregator or front end stays in:
  that is pool output, not the hook's take.
- **User level**: what the final user received, read from the receipt's ERC20 `Transfer` logs.

A fee taken after the pool (router or front end) moves the user number but not the pool number.
A fee the hook takes through PoolManager `take` to itself moves the gross outflow, so excluding
it is what makes the pool number comparable with the quote.
The scan replays **476 sampled swaps**: at pool level 210 clean,
0 shortfall, 266 unknown; at user level
182 clean, 4 shortfall, 290 unknown. Excluding the hook's own take moved **13** swaps from
"quote did not reproduce" to measured clean at pool level; no swap moved the other way.

A **hook** is a distinct non-zero hook address attached to at least one v4 pool that traded in
the window. A hook is `shortfall` if at least one replayed swap settled below the quote and no
re-check contradicted it; `clean` if it had a clean replay and no confirmed shortfall;
`unknown` if every sampled swap was unknown, an unconfirmed shortfall, or it had no replayable
one-in/one-out swap. At user level **4** hooks had a shortfall, **64** were clean, **91**
unknown; at pool level **0**, **72**, **87**.

## Method

1. The original pass pulled every v4 `PoolManager.Swap` event in the window from free public
   RPCs (rotating endpoints, splitting `eth_getLogs` ranges): **72,980 swaps in 3,705 pools**.
2. It resolved pool keys (and hooks) with `PositionManager.poolKeys`, the swap transaction
   calldata, and `PoolManager.Initialize` history. **3,055 of 3,705 pools resolved;
   650 did not.** Of the resolved keys, **1,720 came from a cache of an earlier run**,
   69 from `PositionManager.poolKeys`, **0 from swap calldata**, and
   1,266 from `PoolManager.Initialize`.
3. It sampled up to 5 swaps per hook, preferring the first swap for that pool in its block
   (475 of 476 replays), ERC20 output over native ETH
   (115 native-output replays), single-swap transactions, and a spread across the window.
4. Each swap was replayed against `V4Quoter.quoteExactInputSingle` at block-1 with `hookData 0x`.
   User settlement came from ERC20 `Transfer` logs; pool payout was the **PoolManager
   output-token outflow** in the swap's window, minus any transfer to the pool's own hook or to an
   address the hook forwards that take to. Every transfer stays in `poolPayouts` with a `counted`
   flag, so the arithmetic is auditable.
5. The tolerance is **0.1 bps**. A payout above the quote by more than that is `unknown` with
   reason "quote did not reproduce". Re-checks must reproduce the **same gap** within the same
   tolerance, not merely the same verdict. User level and pool level are re-checked
   independently: a pool-level shortfall is re-run even when the user level was clean.
6. This JSON was re-derived without a new block scan: only the **476 already-sampled swaps** across
   **176 pools** were re-replayed. 436 quotes were fresh; 40 reused the
   quote recorded by the original pass after the fresh call failed. Key recovery for those
   replay targets used swap calldata (79), `PositionManager.poolKeys`
   (73), and left 24 unresolved. The key-source counts in
   step 2 are the original collection pass, not this re-derivation.

## User-level shortfalls (information, not proof)

Four sampled swaps settled below the quote at user level. All four reproduced the same gap on
both re-checks.

| hook | user gap | tx | pool-level |
|---|---:|---|---|
| `0x03d2434d5a9ab7fb46bd3c7956a7c62e0cd46044` | -87.49 bps | `0xcd0759ce…` | unknown: pool paid 101.01 bps **above** the quote; the ~1% extra went to three side addresses, not the hook |
| `0xbbf0b679aee2d9e158730280a29e31e3875065c7` | -29.99 bps | `0xe0acf475…` | clean: pool paid the quote |
| `0xcb3af3db848165720e07e0f24ff1c46466fed040` | -14.94 bps | `0x47893149…` | clean: pool paid the quote |
| `0x8dc3b85e1dc1c846ebf3971179a751896842e5dc` | -1.12 bps | `0x35054024…` | clean: main recipient got the quote (+0.01 bps); the ~1% to the hook itself is excluded |

The quote reproduced the main recipient's leg in the two cases the previous version described as
the quote not reproducing the pool leg at all: exactly
for `0x03d2…`, and within 0.02 bps for `0x8dc3…`. The extra ~1% went to different places. In
`0x8dc3…` it was a PoolManager transfer to the **hook itself**, so it is the hook's own take:
excluding it leaves the pool leg at the quote, and the user's -1.12 bps came from a split after
the main recipient. In `0x03d2…` the main recipient also got exactly the quote, but the
PoolManager paid another ~1% to three side addresses (`0x0f01…`, the dead address, `0x7f03…`),
none of them the hook, so that extra cannot be attributed as a hook take and the pool-level
verdict stays unknown. In `0xbbf0…` and `0xcb3a…` the PoolManager paid the quote and the user
loss happened after the pool. In all four, the user gap is a fee or split outside the pool leg,
not a confirmed pool-level shortfall.

### Hook `0xbbf0b679…`

The quote used empty `hookData`; the real trade's calldata carried its own `hookData`. The
PoolManager paid **12,103,212** in total: **12,066,903** to the swap sender and **36,309**
(0.3%) to `0xBd0c3ba131329943EbF4B81930DDD72c324Ca265`. The two transfers sum to the quote, so
this is clean at pool level. The sender **paid 0.3% less than a quote made with empty
`hookData`; this may be a caller-requested fee (referral / front end), unconfirmed.** The JSON
stores both transfers under `poolPayouts` with `counted: true`, so the total is auditable.

## Why 87 pool-level hooks could not be checked

| reason | swaps |
|---|---:|
| quote did not reproduce (payout above quote by more than 0.1 bps) | 58 |
| pool payout not attributable (ERC-6909 claim or internal balance) | 59 |
| native-ETH output (no ETH `Transfer` log) | 106 |
| quote reverted at block-1 (hook rejected `hookData 0x` or the state was unavailable) | 27 |
| quote failed for another reason | 1 |
| an earlier PoolManager event for the same pool in the block | 15 |

These counts are swaps, not hooks: a hook can have several unknown swaps. 44 hooks had swaps but no replayable one-in/one-out event (zero/zero or malformed `Swap`
events), so they have 0 checked swaps and count as unknown. A hook can have both clean and
unknown swaps; it is only `clean` if it has a clean replay and no confirmed shortfall. A
pool-level shortfall that fails its own re-check is counted in this unknown table, not dropped;
this run had none.

At user level the unknown swaps break down as: settlement not attributable 108,
native output 106, quote did not reproduce 34,
quote reverted 27, earlier pool event 15.

## Subset: swap-delta hooks

Hooks whose address advertises `beforeSwapReturnsDelta` or `afterSwapReturnsDelta` can return a
delta from a swap. Of the **118** such hooks in N: at pool level **0 shortfall, 44 clean,
74 could not be checked**; at user level **3 shortfall, 40 clean, 75 could not be checked**.

## Caveats

1. **Information, not proof.** A shortfall here is a reproducible quote-vs-settlement gap, not
   the on-chain `ShortfallProof`. The Hook Watch contract remains the authority for a pool.
2. **Block-1 is not a perfect pre-state.** The hook's own storage, `block.timestamp` and
   `block.number` can differ at block-1. The same-block check is per pool; it does not see
   other pools sharing the hook.
3. **`hookData` is always `0x` in the quote.** A hook that reads `hookData`, `msg.sender` or
   `tx.origin` can quote a different path or revert. This cuts both ways: it can hide a take
   or invent one. An upward gap is therefore `unknown`, never clean.
4. **Pool level is a total, not a recipient list.** It sums every output-token transfer from
   the PoolManager in the swap's window, except transfers to the hook itself and to addresses the
   hook forwards its take to. A transfer to an unrelated third-party fee address is included, so a
   later split inside that address does not move the pool number. User level is what reached the
   final user. The excluded transfers stay in `poolPayouts` with `counted: false`.
5. **A hook's own take is excluded, not guessed.** Only a transfer whose recipient is the pool's
   hook, or an address the hook itself transfers the output token to in the same swap window, is
   removed from pool-paid. Extra outflow paid directly by the PoolManager to an unrelated address
   stays in and can still make the pool-level verdict unknown ("quote did not reproduce"). If a
   hook takes its cut as an ERC-6909 claim rather than an ERC20 `Transfer`, the outflow is not
   attributable and the swap is could-not-check, not clean and not shortfall.
6. **Native-ETH output is not measurable from a free public receipt.** Raw ETH sent by the
   PoolManager emits no log. A WETH9 `Withdrawal(src, wad)` after the swap is decoded and
   reported as information only; the final ETH recipient is not observable.
7. **Archive limit.** Free publicnode stopped serving archived `Initialize` logs partway back.
   **650 of 3,705 pools are unresolved** because they were created before that
   boundary and were not in `PositionManager.poolKeys` nor recoverable from swap calldata.
   Hooks used only by unresolved pools are missing from N, so N is a lower bound on the number
   of hooks with real trades.
8. **Sampling, not a census.** Up to 5 swaps per hook. A hook can take on an unsampled swap.
9. **Exact-output swaps are not detected.** The replay always quotes the amount actually paid
   in, which is exact for exact-input swaps and may differ by rounding for exact-output swaps.

## Per-hook table

Columns: hook, pool status, user status, swaps checked, user clean, user shortfall,
user unknown, largest user shortfall in bps (`—` means no confirmed user shortfall). There were
0 pool-level shortfalls.

| hook | pool | user | swaps | clean | shortfall | unknown | worst user gap bps |
|---|---|---|---:|---:|---:|---:|---:|
| `0x03d2434d5a9ab7fb46bd3c7956a7c62e0cd46044` | unknown | shortfall | 5 | 1 | 1 | 3 | 87.49 |
| `0xbbf0b679aee2d9e158730280a29e31e3875065c7` | clean | shortfall | 5 | 0 | 1 | 4 | 29.99 |
| `0x00b9072625b8c10d21066e39c6ac5f6d82320fc0` | unknown | unknown | 5 | 0 | 0 | 5 | — |
| `0x02f4d74e76245d249b364203bf4051144c70e080` | clean | unknown | 5 | 0 | 0 | 5 | — |
| `0x0469a4bd3724dc86c9542f4694c976da13c450c0` | clean | clean | 5 | 1 | 0 | 4 | 0.00 |
| `0x099531bdb6aa48148be6c3365e6d20fc42ac40c0` | clean | clean | 5 | 2 | 0 | 3 | 0.00 |
| `0x117b211d81951e85a0f6ec0d10ce629030c38fc0` | unknown | unknown | 5 | 0 | 0 | 5 | — |
| `0x1258e5f3c71ca9dce95ce734ba5759532e46d040` | unknown | unknown | 5 | 0 | 0 | 5 | — |
| `0x1270d979f91947a8ec8ab58094f1e3270ff300cc` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0x1cc5d310ed0f99076e4dedf0197f1545df5b0080` | clean | clean | 5 | 1 | 0 | 4 | 0.00 |
| `0x1e2ba99fb80ce3b93b10f8f503b03c3b06ce2800` | clean | clean | 5 | 1 | 0 | 4 | 0.00 |
| `0x1e549354366c480cc298919e014fb95ec0a370c0` | clean | unknown | 5 | 0 | 0 | 5 | — |
| `0x1f91c998e7c2f4b690d75bdbf6502bdcd6e02acc` | clean | clean | 5 | 1 | 0 | 4 | 0.00 |
| `0x20b6f0183bd1cb3956938b0f4f0a5c654bcc40cc` | clean | clean | 5 | 4 | 0 | 1 | 0.00 |
| `0x23321f11a6d44fd1ab790044fdfde5758c902fdc` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0x23ab2e6d4ab0c5f872567098671f1ffb46fd2500` | clean | clean | 5 | 2 | 0 | 3 | 0.00 |
| `0x268a3829ae6fb173d9221e0feb1444f123118044` | clean | clean | 5 | 5 | 0 | 0 | 0.00 |
| `0x3e83479b2276ecfb7c7181f67b5d092d3511e0c4` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0x4440854b2d02c57a0dc5c58b7a884562d875c0c4` | unknown | unknown | 5 | 0 | 0 | 5 | — |
| `0x4d882ba4f1c50096909cbd6b061549de77a128c4` | clean | clean | 5 | 2 | 0 | 3 | 0.00 |
| `0x51ab3586aa9caea232d2e34fa34d10b777232840` | clean | clean | 5 | 4 | 0 | 1 | 0.00 |
| `0x570a48f96035c2874de1c0f13c5075a05683b0cc` | unknown | clean | 5 | 1 | 0 | 4 | 0.00 |
| `0x592e317e3d607e77b4244aa6ea2493daf1ede8c4` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0x59f39091fd6f47e9d0bcb466f74e305f1709bac4` | clean | clean | 5 | 2 | 0 | 3 | 0.00 |
| `0x5cba469b3e3a48b4ba2f0e3585c63a215891a145` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0x5e178bb3407f80f29f542129853244e7ef409040` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0x5e619fd0e246707481bfd1bcae8b6a6b9df240cc` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0x614ee13a0abd240b62fba0fb53b2b3c52248a145` | clean | clean | 5 | 1 | 0 | 4 | 0.00 |
| `0x659371fba4e97ebd6d0d8e5e3589270cc8a5e8c4` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0x6ac86838664940ccb11fe6f1c13a55b9868ac0cc` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0x72c7c71be985b26e52448a1e15d5f8c51c4180cc` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0x7ee62731ef799f653e520a26f9428b419ecbd000` | clean | clean | 5 | 5 | 0 | 0 | 0.00 |
| `0x81f989dcb1677ccea3a4f822aa871c08bd2400c4` | clean | clean | 5 | 2 | 0 | 3 | 0.00 |
| `0x87ac7aeab6cf7908788efd98e1d9be6e589900cc` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0x8a5ec57f4aea8bb1a686ecce3cf84abeeae580cc` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0x92ff8b30a397b05097dffc884df5978bba6880cc` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0x9b6ec5fc6f611088a9d2ee67de836c6cee8ea8c4` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0x9c7155d7216454d9d894f792c8b5c564f2c66acc` | clean | clean | 5 | 1 | 0 | 4 | 0.00 |
| `0x9d11f9505ca92f4b6983c1285d1ac0aaff7ec0c0` | unknown | unknown | 5 | 0 | 0 | 5 | — |
| `0x9e39e2aea10df684c9bef7a6ce52c02a26bf98cc` | clean | clean | 5 | 1 | 0 | 4 | 0.00 |
| `0xa5cb63b540d4334f01346f3d4c51d5b2fff050c0` | clean | clean | 5 | 5 | 0 | 0 | 0.00 |
| `0xa6c8d7514785c4314ee05ed566cb41151d43c0c0` | clean | clean | 5 | 4 | 0 | 1 | 0.00 |
| `0xa7dd5939d1d9b6a82a7ca660077feb02605f2000` | clean | clean | 5 | 5 | 0 | 0 | 0.00 |
| `0xaa4b4fabf41754e759338778e6031a156eea6acc` | clean | unknown | 5 | 0 | 0 | 5 | — |
| `0xab60e33e7af5f369607a94626c3718abbcc95000` | clean | clean | 5 | 5 | 0 | 0 | 0.00 |
| `0xaff7439c7e620e7a57e8b19e2a2446138d3c68c4` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0xb0b24b89db0dafbe43c5b40226b63a179f592880` | clean | clean | 5 | 4 | 0 | 1 | 0.00 |
| `0xb1c1fd3e66dde146ef2bd5de8e61b9f8c64f8840` | clean | unknown | 5 | 0 | 0 | 5 | — |
| `0xb3e762d40c94d9d1f24b232b23893bf6c58840cc` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0xb429d62f8f3bffb98cdb9569533ea23bf0ba28cc` | unknown | unknown | 5 | 0 | 0 | 5 | 0.00 |
| `0xbb2a7c05b4359fee04b7d34c33726b4dbb6ba080` | clean | clean | 5 | 1 | 0 | 4 | 0.00 |
| `0xbb7784a4d481184283ed89619a3e3ed143e1adc0` | clean | clean | 5 | 5 | 0 | 0 | 0.00 |
| `0xbdf938149ac6a781f94faa0ed45e6a0e984c6544` | clean | clean | 5 | 4 | 0 | 1 | 0.00 |
| `0xbea11b032bfb6d7e20b9fd975c0211ad81a03a80` | clean | clean | 5 | 5 | 0 | 0 | 0.00 |
| `0xc004d76c6ff3c3133ea799e1f1dc5bfd59df00cc` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0xc1841d6f3cb28915d4ffee440a918337c59a80cc` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0xc63ef7da2fa09bdabc159cd4a294dd42c3e84b80` | clean | clean | 5 | 2 | 0 | 3 | 0.00 |
| `0xc8558f65275eb7c9ad459eebe55e21728bd728c4` | clean | clean | 5 | 4 | 0 | 1 | 0.00 |
| `0xc8d077444625eb300a427a6dfb2b1dbf9b159040` | unknown | unknown | 5 | 0 | 0 | 5 | — |
| `0xd1945745fa697d8ea4278b5f4da3ce008025e8c4` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0xd33398d46cb5749c7319ae1fabc498cdeb0f0fc0` | unknown | unknown | 5 | 0 | 0 | 5 | — |
| `0xd60d6b218116cfd801e28f78d011a203d2b068cc` | unknown | unknown | 5 | 0 | 0 | 5 | 0.00 |
| `0xde6791f85050d27cdc62747917f9c27ef1f040cc` | clean | clean | 5 | 2 | 0 | 3 | 0.00 |
| `0xe06b74d2bf13e455ffc71020a3e538df1b1c00cc` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0xe0e675392fc7cfc614fb4c14ec5e627a3cc3c0cc` | clean | clean | 5 | 2 | 0 | 3 | 0.00 |
| `0xe8dfa06c948f457f0fa45ca7ce3736fc74f4d0c4` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0xece3a86c1bfe73f74f8feb803756c497a59280cc` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0xeeee3da335342996ab288fbcf70fbe5f9ed81040` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0xf0930639457a2e64b4fa08fabe055b8dc840cac0` | clean | clean | 5 | 5 | 0 | 0 | 0.00 |
| `0xf2869e5f41cc054f821f873d928db8996cd980cc` | clean | clean | 5 | 2 | 0 | 3 | 0.00 |
| `0xf5521c33915995806115bddb668513b08e4a1000` | clean | clean | 5 | 4 | 0 | 1 | 0.00 |
| `0xfac425daaa5535e351edc816b3efeb860b1e28c4` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0xfad27bc5ef16a0a2aa3049953c25a48e8858b0c0` | clean | clean | 5 | 3 | 0 | 2 | 0.00 |
| `0x28883ef0f9af117a01b981f80383a4a2655c20cc` | unknown | unknown | 5 | 0 | 0 | 5 | 0.00 |
| `0x985c14baa2a18316ffda0aefb3a632fadfca2acc` | unknown | unknown | 5 | 0 | 0 | 5 | 0.00 |
| `0xbd53d10cc87127a6dcc38cbf285688e8dacf6acc` | unknown | unknown | 5 | 0 | 0 | 5 | 0.00 |
| `0x7c672f3850afadcb8f83478e0a2a90d109fa6044` | unknown | unknown | 5 | 0 | 0 | 5 | 0.00 |
| `0x2fd54aaf84023eda60bd65edb5914c1a306850cc` | unknown | unknown | 5 | 0 | 0 | 5 | 0.00 |
| `0x5e320ea6278107968c119942e57d876c5f922acc` | unknown | unknown | 5 | 0 | 0 | 5 | 0.00 |
| `0xc90eddf51569270e06270ea98f7efff828dde0cc` | unknown | unknown | 5 | 0 | 0 | 5 | 0.00 |
| `0xe778b16562835045bf1752b4359c9bb405cfe8cc` | unknown | unknown | 5 | 0 | 0 | 5 | 0.00 |
| `0x8dc3b85e1dc1c846ebf3971179a751896842e5dc` | clean | shortfall | 4 | 0 | 1 | 3 | 1.12 |
| `0x2588587e21d5df55c80abccd555c3d9b9365e8c8` | unknown | unknown | 4 | 0 | 0 | 4 | — |
| `0x34a45c6b61876d739400bd71228cbcbd4f53e8cc` | unknown | unknown | 4 | 0 | 0 | 4 | 0.00 |
| `0x3b2b979df21036cee51b8debb13100e2cb8deacc` | clean | unknown | 4 | 0 | 0 | 4 | — |
| `0x4519e2b040ff1b64fa03abe2aef0bc99d7cceaa8` | unknown | unknown | 4 | 0 | 0 | 4 | — |
| `0x6cabe2fd9fb60c5afcab7de732b0a224fc382eec` | unknown | unknown | 4 | 0 | 0 | 4 | — |
| `0xf8c3f4243c4d8c02831a718a7978fd869f094300` | unknown | unknown | 4 | 0 | 0 | 4 | — |
| `0x15e5e7206c661a1e881f5cd33a94eaf2328fa8cc` | unknown | unknown | 4 | 0 | 0 | 4 | 0.00 |
| `0x4cae17bff3afdd70b7db4176a92dd636593e5880` | clean | clean | 3 | 3 | 0 | 0 | 0.00 |
| `0x51bba15255406cfe7099a42183302640ba7dafdc` | clean | clean | 3 | 2 | 0 | 1 | 0.00 |
| `0x73055a7006ef788673914c077e56ec0911865040` | clean | clean | 3 | 3 | 0 | 0 | 0.00 |
| `0x9811f10cd549c754fa9e5785989c422a762c28cc` | unknown | unknown | 3 | 0 | 0 | 3 | 0.00 |
| `0x1cfead8e66cebc5e51093dfd247ad34f841740c4` | clean | clean | 2 | 1 | 0 | 1 | 0.00 |
| `0x5cd525c621afca515bf58631d4733fba7b72aae4` | unknown | unknown | 2 | 0 | 0 | 2 | — |
| `0x5e5d19d22c85a4aef7c1fdf25fb22a5a38f71040` | unknown | unknown | 2 | 0 | 0 | 2 | — |
| `0xa1b6598f5bd16d44b7774766aac266b5ee6f50cc` | unknown | unknown | 2 | 0 | 0 | 2 | — |
| `0xff0dee5364c5cb56e7a5752f1ab8013d75ad4844` | unknown | unknown | 2 | 0 | 0 | 2 | — |
| `0xcb3af3db848165720e07e0f24ff1c46466fed040` | clean | shortfall | 1 | 0 | 1 | 0 | 14.94 |
| `0x061023911da6feb0e829f7c7a13f288a7173a5c7` | unknown | unknown | 1 | 0 | 0 | 1 | — |
| `0x0d9ddcc907658e3c61318d0f979f978e600aa880` | clean | clean | 1 | 1 | 0 | 0 | 0.00 |
| `0x1072ec0c0a02c3112482edbc3c1a2c371c8328cc` | unknown | unknown | 1 | 0 | 0 | 1 | — |
| `0x121f94835dab08ebaf084809a97e525b69e400cc` | clean | clean | 1 | 1 | 0 | 0 | 0.00 |
| `0x142a7e2ca5d9497695619e77244f6975e7f44040` | unknown | unknown | 1 | 0 | 0 | 1 | — |
| `0x265f6a4b85747c8231b79c6d72481879c9878040` | unknown | unknown | 1 | 0 | 0 | 1 | — |
| `0x2f7754e19b692c5b7bee4220c90f2c43b17108c4` | unknown | unknown | 1 | 0 | 0 | 1 | — |
| `0x47ec48c74f3069e9ae69406197821996d80200cc` | unknown | unknown | 1 | 0 | 0 | 1 | — |
| `0x6b9d4fafb166548e20c2d0d1fb180098a8808088` | unknown | unknown | 1 | 0 | 0 | 1 | — |
| `0x8f29bd5c8429730fa4c46e6295c4e679ededd0cc` | clean | unknown | 1 | 0 | 0 | 1 | — |
| `0x9278f6e55ce58519c79dc1ab0ad3b29ea7821040` | unknown | unknown | 1 | 0 | 0 | 1 | — |
| `0x9ea932730a7787000042e34390b8e435dd839040` | unknown | unknown | 1 | 0 | 0 | 1 | — |
| `0xdf8ab9e24e4114bb21df3d1256da2684722ae880` | unknown | unknown | 1 | 0 | 0 | 1 | — |
| `0xf8df392d399af9c1235b02e5df8c56fedb7978cc` | unknown | unknown | 1 | 0 | 0 | 1 | — |
| `0xff34afdcd0f42205432934b118e87a09b2a7a145` | unknown | unknown | 1 | 0 | 0 | 1 | — |
| `0xf785bb58059fab6fb19bdda2cb9078d9e546efdc` | unknown | unknown | 1 | 0 | 0 | 1 | 0.00 |
| `0x0e09e1669a5c021a0affff08603f740f2d176488` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x125ca4450aa566011b40c186d17cf79778492888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x146745d9bb065a93a5428def98da247e942d2888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x17da3aa3d761ff479277d18c5a11a041a2b2e58b` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x1ab4255ba8ec29cbf9142b78e67b0322b7c1e488` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x1e86a6818f1bc1fe47383d94a16848712d7effff` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x21b3ecfc9f98d0797d61e25d13530193e7fb6888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x33c30e44a46e6df9eda474e1e26237d523ca2888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x3d72a3b57038753a89988dc2c06d508ebea42488` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x42c64248fcfa85362b98df308b447f6067d22888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x4b87cc55fac4b068f5d0ac67bae0e072fc592888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x4c90037094134c2a8062ee41bfb9c44c9299a888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x52bf1a8075581c2e40854d3ece7181e1fb41258b` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x5842be67fce7bac0f0d5d497b9310b5e1a9f2488` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x661c7a79b59032b6901d711dafe4e2797e81a58b` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x75340154bf95f1c9f7c57cf71aad9e8d42002888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x7612840d33203a7a90343cd63c1d189be32b2888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x77132a6b5760651447da262b1180430ae84e2888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x79543945c0b40bb8c42936fa83c8a6e8c1d92488` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x8c3c4ba60a8608e8786a09b2f1df4715bd0a2888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x9388fccc70a90e268dbe8a4fbc5e7024ebf86888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x96da79edd792862a370fe113434a7e8c23232888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0x9a700f0e8bd77aacce5304cb707c1b7fe9722888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xa08bb66a01ec12518b09500f2dd0adc3e3192888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xa17be220bfb2325482b32e5c6e3d7cf2b7702888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xa1c07422cf2074b493ec756e38c52525aba82888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xa1d866042c0989570cc35ce102c03d14184ee888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xa1dfe862f1111f5e9d466fd4d7297d7d4fa76888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xa27c837fff49db0089f639a5ae2362c17f7b2888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xa2f810c4ca8adadae2d383ddcb6c95a8d1fa2888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xa83a79b6f22868f440d33a011c21bd5e0c2f2888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xac7dd814b74a18639e9dff5c0b8bc350547f8088` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xb08211d57032dd10b1974d4b876851a7f7596888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xbd864d93f0a3b9b1605ba79d4b809f13d7202488` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xc88db5e503ceff3a9c09850ff325274686ae6488` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xce0b0b122f34153b3f0ded830ea71e91b3aae488` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xce63af36492118cbcc652c740e27b961b0b52888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xd1e269ece876cae343b3f810c0de660bd2bea488` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xda12f29649d9678ad074bef1a3f171fe890b2888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xe1bfc7472b7ff094426ace3cecbb54b162a22888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xeb9b1163b1eb51b00f53a6b2133430bd42832888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xf70b71605f1c0a8ff7580557645bb7e29fe495c8` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xfb790c7fe24506a9394596056e9276b421c86888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
| `0xfe0fa22ee5d0b60acda3d226bd1adb7312c62888` | unknown | unknown | 0 | 0 | 0 | 0 | — |
## Reproduce

The exact original collection run (it needs its local cache to skip the slow key-history pass):

```bash
cd forensics
bun install
bun src/scan-wide.ts --chain base --from-block 66330001 --to-block 66405000 \
  --per-hook 5 --concurrency 4 --max-calldata 500 --calldata-attempts 2 \
  --history-workers 3 --pace 150 --init-from 51500000 \
  --cache /tmp/wide-cache.json --out out/base-scan-wide.json
```

Re-derive this JSON from the swaps already sampled (no block scan):

```bash
cd forensics
bun src/scan-wide.ts --rescan-json out/base-scan-wide.json \
  --out out/base-scan-wide.json --pace 80 --concurrency 4 --recheck 2
```

`bun test` is offline and does not hit the network. Public RPCs move; a fresh scan at a later
block will produce a different N and different swaps.

## Files

- `forensics/src/scan-wide.ts` — the scan, the two-level summary and `--rescan-json`.
- `forensics/src/rpc.ts` — rotating free-RPC pool, range splitting, cooldowns, revert handling.
- `forensics/src/wide.ts` — sampling and per-hook summary (offline-tested).
- `forensics/src/replay.ts` — one-swap replay, user and pool settlement, native-output trace.
- `forensics/src/decode.ts` — decoding, quote comparison, re-check tolerance.
- `forensics/out/base-scan-wide.json` — raw results for this run.
