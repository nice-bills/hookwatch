# Lane `ens` — ENSv2 names for Hook Radar hooks

Status: **works end-to-end on a local anvil fork of Ethereum Sepolia.** No real
network deployment was made (no keys/funds/public deploy), and nothing outside
`ens/` was edited.

Every hook Hook Radar has seen gets an ENSv2 name:

```
<hook address lowercase, no 0x>.hooks.hookwatch.eth
```

with these text records, mirrored from `IHookWatch.record(hook)`:

| record | value |
| --- | --- |
| `hookwatch.status` | `clean` \| `flagged` (`flagged` when `shortfalls > 0`) |
| `hookwatch.clean` | `cleanTrades` |
| `hookwatch.shortfalls` | `shortfalls` |
| `hookwatch.worst-gap-bps` | `worstGapBps` |
| `hookwatch.last-proof` | latest `ShortfallProof` id for that hook, or `""` when it has no proof |
| `agent-context` | ENSIP-26 description of the record + "refuse flagged hooks" |

`hookwatch.eth` itself also carries an ENSIP-26 `agent-context` describing Hook
Watch and the naming scheme.

## Commands (all from `ens/`)

```bash
./run-spike.sh                  # starts a throwaway anvil fork on :8548, runs the spike, kills anvil
bun test                        # 22 tests; starts its own anvil fork if :8548 is free, stops it
bun src/setup.ts                # full local setup on an anvil already on :8548; mirrors the real
                                # Hook Radar router named in ../deployments/11155111.json (or HOOKWATCH_ADDRESS)
bun src/keeper.ts               # sync every hook in hooksSeen() into ENS
bun src/keeper.ts 0x<40 hex>    # sync one hook
bun src/lookup.ts 0x<40 hex>    # agent-side lookup (exit 2 when the hook has no ENS record)
bun src/live.ts                 # real-network setup + keeper (RPC_URL + HOOKWATCH_KEY_FILE; see "Live mode")
```

`./run-spike.sh` refuses to run if something already owns port 8548; stops its
own anvil on exit. To run the raw command yourself:

```bash
anvil --fork-url https://ethereum-sepolia-rpc.publicnode.com --port 8548 &
cd ens && bun src/spike.ts
```

Acceptance output of the spike ends with:

```
[spike] getEnsText(hookwatch.eth, hookwatch.status) = "clean"
[spike] SUCCESS
```

### Environment

| var | default | meaning |
| --- | --- | --- |
| `ANVIL_RPC` | `http://127.0.0.1:8548` | fork RPC |
| `RPC_URL` | `$ANVIL_RPC` | RPC for setup/keeper/lookup |
| `SEPOLIA_RPC` | publicnode Sepolia | fork source when a test spawns anvil |
| `HOOKWATCH_ROOT` | `hookwatch.eth` | root 2LD to use |
| `HOOKWATCH_NAMESPACE` | `hooks.<root>` | subtree name |
| `OWNER_PRIVATE_KEY` | anvil key 0 | registrar/root owner |
| `KEEPER_PRIVATE_KEY` | anvil key 1 | keeper (ROLE_SET_TEXT + ROLE_REGISTRAR) |
| `HOOKWATCH_ADDRESS` | — | override Hook Radar address (real router, no mock seed) |
| `HOOKWATCH_FROM_BLOCK` | `0` | first block the keeper scans for `ShortfallRecorded`; set it to the Hook Radar deploy block on a real network |
| `HOOKWATCH_LOG_CHUNK` | `50000` | `eth_getLogs` range size (lower it if the RPC caps ranges lower) |
| `ENS_RESOLVER`, `ENS_HOOKS_REGISTRY`, `ENS_HOOK_REGISTRY` | from `deployments.local.json` | address overrides |
| `ENS_DEPLOYMENTS` | `deployments.local.json` | deployment file path |
| `HOOKWATCH_KEY_FILE` | — | **live mode only**: path to the wallet key file |
| `HOOKWATCH_ALLOW_ANVIL` | — | `1` only in `test/live.test.ts`: permits fork anvil helpers |
| `ENS_LIVE_DEPLOYMENTS` | `deployments.live.json` | live-mode deployment output |
| `CANARY_ADDRESS`, `TRADER_ADDRESS` | live wallet | agent seat wallets |
| `CANARY_AGENT_ENDPOINT`, `TRADER_AGENT_ENDPOINT` | empty | ENSIP-26 endpoints |
| `CANARY_URL`, `TRADER_URL` | `<HOOKWATCH_URL>/agents/<seat>` | seat URLs |
| `CANARY_AGENT_ID`, `TRADER_AGENT_ID` | from ENS `agent-id` | pin an ERC-8004 id |

## What was built

1. **Spike** (`src/spike.ts`) — register a `.eth` name via the ENSv2
   `ETHRegistrar` commit/reveal, deploy a `PermissionedResolver` proxy through
   the `VerifiableFactory`, `setText` with the DNS-encoded name, read back with
   viem `getEnsText` through the `UpgradableUniversalResolverProxy`.
2. **Namespace** (`src/setup.ts`) — real subregistry tree, not only wildcard:
   ```
   ETHRegistry (hookwatch.eth)
     └─ subregistry → UserRegistry U
          └─ "hooks" (reserved entry) subregistry → UserRegistry H
               └─ "<hook>" reserved entries → PermissionedResolver
   ```
   Each hook gets an ERC-1155 reserved token in `H` (`owner = 0`, resolver set),
   so it exists in the registry hierarchy; its records live in the resolver.
   ENSIP-10 wildcard resolution also works for labels with no token (proved by
   the `wildcard` test), so a new hook resolves as soon as the keeper writes its
   first record.
3. **Keeper** (`src/keeper.ts`) — reads `hooksSeen()`, `record(hook)` and the
   hook's latest proof id from `ShortfallRecorded` logs (indexed by hook), reads
   the current ENS texts first, and only when they differ ensures the hook label
   exists in `H` and writes all six records in one
   `PermissionedResolver.multicall`. An unchanged hook costs no transactions.
   No proof is written as `""`, never as proof id `0`.
4. **Agent lookup** (`src/lookup.ts`) — `lookupHookStatus(hook)` and
   `isHookFlagged(hook)`, exported for the agents lane. One ENS lookup, no
   Hook Radar RPC needed.

## ENSv2 contracts and functions that worked

All addresses from <https://docs.ens.domains/learn/deployments#sepolia-ensv2>
(check 2026-12-05). Sepolia only.

| Contract | Functions used |
| --- | --- |
| `ETHRegistrar` `0xf633e7FC…a3d3` | `isAvailable`, `makeCommitment`, `commit`, `MIN_COMMITMENT_AGE`, `getRegisterPrice`, `register`, event `NameRegistered` |
| `VerifiableFactory` `0xDa70306C…2991` | `deployProxy`, `proxyLogic`, event `ProxyDeployed` |
| `PermissionedResolverImpl` `0x115eb53F…2b2C` (as UUPS proxy) | `initialize(grants,calls)`, `setText`, `multicall`, `grantRootRoles`, `hasRootRoles`, `resolve` |
| `UserRegistryImpl` `0x0822d199…a126` (as UUPS proxy) | `initialize`, `register`, `getStatus`, `findTokenId`, `getResolver`, `getSubregistry`, `grantRootRoles`, `hasRootRoles` |
| `ETHRegistry` (PermissionedRegistry) `0xD4eBcbBd…8B4` | `findOwner`, `findTokenId`, `getState`, `getStatus`, `getResolver`, `getSubregistry`, `setSubregistry` |
| `UpgradableUniversalResolverProxy` `0xeEeEEEeE…EeEe` | `findResolver`, `resolve` (indirectly via viem `getEnsText`) |
| `MockUSDC` `0x240b0316…14aa` | `balanceOf`, `mint`, `approve` |

ENSIP-26 keys `agent-context` (and `agent-endpoint[<protocol>]` exists in the
keeper's key list) are read like any other text record.

## Gotchas found (and handled)

- **`VerifiableFactory.predictProxyAddress()` is wrong** (or at least does not
  match its own deployment): for our args it returned `0x2C8C…` while `deployProxy`
  produced `0x66a8…`. We compute the address from the documented formula
  (`proxyLogic` + `keccak256(abi.encode(msg.sender, salt))`, CREATE2 from the
  factory) in `predictProxy()`. A wrong pre-check caused a `CreateCollision`
  revert until fixed.
- **Sepolia's anvil key 0 has EIP-7702 delegation code** (`0xef0100…`). ERC-1155
  minting treats it as a contract and reverts `ERC1155InvalidReceiver`. Setup and
  spike clear the delegation with `anvil_setCode(addr, "0x")` on the fork. On a
  real deployment use a plain EOA.
- **`findTokenId(label)` is not an existence check**: it returns the
  deterministic token id even for an `AVAILABLE` label. Use
  `getStatus(id)` (`0 = AVAILABLE`, `1 = RESERVED`, `2 = REGISTERED`).
- **PermissionedResolver has no record getters.** Reads must go through the
  Universal Resolver (`resolve(name, data)` / viem `getEnsText` with
  `universalResolverAddress`); `getEnsText` without that address uses the ENSv1
  resolver and returns nothing.
- `PermissionedResolver` setters take the **DNS-encoded full name**, not a
  namehash. viem `packetToBytes` + `normalize` handles it.
- The `.eth` registration needs `MIN_COMMITMENT_AGE` (60s); the spike advances
  anvil time with `evm_increaseTime` instead of sleeping. Anvil's clock jump also
  affects expiry timestamps, so setup computes expiries after registration.
- Root name is registered for 1 year; child reserved entries are given a
  longer (5-year) expiry so they do not expire before the demo.

## What does not work / limitations

- **Nothing was deployed to real Sepolia.** `hookwatch.eth` *was available* on
  the fork's Sepolia state at block ~12,275,134, and the spike registers it there,
  but registering it for real needs ETH/USDC, a real key, and an explicit
  go-ahead (project rules). The keeper therefore currently points at a fork.
- `findLastProof` needs an RPC that can serve `eth_getLogs` back to the Hook Radar
  deploy block (or to `HOOKWATCH_FROM_BLOCK`). A pruned anvil fork only keeps the
  blocks around its fork point; the keeper shrinks the query until it fits and
  stops below it, which is fine for the demo (proofs are recent). On a real
  network set `HOOKWATCH_FROM_BLOCK` to the deploy block.
- Subname tokens are **reserved** (`owner = 0`): ENS owns nothing, the records are
  the product. To let third parties own their hook's subname, promote the
  reserved entry (`ROLE_REGISTER_RESERVED`) and let them set a resolver.
- The keeper key holds `ROLE_SET_TEXT` on the resolver root **and**
  `ROLE_REGISTRAR` on the hooks registry (needed to create new subname tokens).
  It holds no `SET_RESOLVER`/`LINK`/`UPGRADE`; `keeperRoles()` asserts this in
  tests. Only `ROLE_SET_TEXT` is security-sensitive.
- Record updates are normal on-chain transactions (one `multicall` per hook), so
  each keeper run costs gas. No CCIP-read/offchain resolver is used.
- `lookup.ts` assumes the Sepolia ENSv2 deployment exists at the RPC (a fork of
  Sepolia or the real chain). Pointing it at an empty anvil will return `null`.
- Architecture limitation from `docs/ARCHITECTURE.md`: "clean" means clean when
  swapped through Hook Radar; a hook can still behave honestly for this router.

## Files

| file | purpose |
| --- | --- |
| `src/config.ts` | ENSv2 addresses, roles, namespace, keys, record keys |
| `src/abis.ts` | verified ENSv2 + IHookWatch + MockHookWatch ABIs |
| `src/names.ts` | hook label/name + DNS encoding helpers |
| `src/records.ts` | record ⇄ text conversion, parsing |
| `src/client.ts`, `src/anvil.ts` | viem clients, test-only anvil fork helper |
| `src/ensv2.ts` | registrar, factory, resolver, registry operations |
| `src/spike.ts` | step-1 spike |
| `src/setup.ts` | full local deployment + seed + seats + first keeper run |
| `src/live.ts` | real-network setup + keeper (key file, no anvil, waits commitment) |
| `src/seats.ts` | canary/trader agent seats, ENSIP-25 keys, root records |
| `src/erc8004.ts` | ERC-8004 identity probe/registration/reuse |
| `src/keeper.ts` | live keeper (record mirroring, role check) |
| `src/lookup.ts` | `lookupHookStatus` for agents |
| `contracts/src/MockHookWatch.sol` | read-compatible stand-in for tests |
| `test/*.test.ts` | unit + full e2e |
| `run-spike.sh` | throwaway anvil fork lifecycle for the spike |

## Review round 1 fixes (2026-12-05)

- **H3 — mirrors the real router by default.** `setup.ts` resolves the router in
  this order: `opts.hookwatch`, `HOOKWATCH_ADDRESS`, `hookWatch` in
  `../deployments/11155111.json`, then the seeded `MockHookWatch` (tests / no
  deployment only). With a real address it checks the address has code, skips all
  mock seeding, and still runs the keeper. Tests pass `hookwatch: 'mock'`
  explicitly; a new test proves an explicit router address is never seeded.
- **M3 — `last-proof` never lies.** The latest proof id comes from one
  `ShortfallRecorded` `getLogs` indexed by the hook topic (chunked, pruned-history
  aware), not a 500-id scan. A hook with no proof gets `""`; `textsToStatus`
  parses empty as `null`, while proof id `0` stays `0`.
- **M4 — unchanged hooks cost nothing.** `syncHook` reads the current text
  records first and skips both the subname check and the multicall when they
  already mirror the on-chain record. `SyncedHook.changed` reports whether a run
  wrote. Test: a second `syncAll` leaves the keeper nonce unchanged.
- **M6 — the limit is in the agent-context.** Both `agent-context` bodies (keeper
  and `records.ts`, plus the root record) end with: "clean = paid what the Quoter
  promised on trades through Hook Radar. A hook can treat other routers
  differently; route through Hook Radar in Protect mode to get the guarantee."

Acceptance after the fixes: `bun test` 29 pass / 0 fail; `./run-spike.sh` exit 0
(`[spike] SUCCESS`).

## Round-2 fixes
- `bun src/setup.ts` needs a deployed router (from `../deployments/11155111.json` or `HOOKWATCH_ADDRESS`); pass `--mock` to use the seeded MockHookWatch instead.
- Tests no longer rewrite `deployments.local.json`.
- The keeper scans proof logs from the router deploy block (`deployBlock` in the deployment record, or `HOOKWATCH_FROM_BLOCK`), and skips the scan when the shortfall count in ENS is unchanged.

## Live mode (real Sepolia, no anvil)

```bash
RPC_URL=https://sepolia.gateway.tenderly.co \
HOOKWATCH_KEY_FILE=/secure/path/sepolia.key \
bun src/live.ts
```

- The wallet is read from the file at `HOOKWATCH_KEY_FILE` (bare `0x…` hex or a
  JSON object with `privateKey`); its contents are never logged or copied.
- `RPC_URL` is required (no localhost fallback) and **chainId 1 is always
  refused**.
- No `anvil_*` / `evm_*` calls: no funding, no delegation clearing, no clock
  jump. The `.eth` commit/reveal really waits `MIN_COMMITMENT_AGE` with a
  countdown (the registrar needs a block timestamp strictly greater than
  `commitmentAt + minAge`).
- Every transaction is printed as
  `https://sepolia.etherscan.io/tx/<hash>` (including the ERC-8004
  registration).
- MockUSDC is minted only when the root name still has to be registered (the
  Sepolia fee is a few test USDC).
- Idempotent: an existing `hookwatch.eth` owned by this wallet, the
  resolver/registry proxies, the `hooks.*` subtree, the seats and unchanged
  records are reused. A second run sends **zero transactions**.
- `HOOKWATCH_ALLOW_ANVIL=1` is a fork-test-only escape hatch (used by
  `test/live.test.ts`): it re-enables `anvil_setCode` / `anvil_setBalance` /
  `evm_increaseTime`. It is refused unless the RPC is localhost and never
  permits chainId 1.

Fork acceptance (anvil key 0 in a temp key file, deleted afterwards; the test
harness deploys `MockHookWatch` and passes its address):

```bash
anvil --fork-url https://sepolia.gateway.tenderly.co --fork-block-number 12275380 --port 8548 --chain-id 11155111
RPC_URL=http://127.0.0.1:8548 HOOKWATCH_KEY_FILE=/tmp/anvil-key \
  HOOKWATCH_ALLOW_ANVIL=1 HOOKWATCH_ADDRESS=0x<MockHookWatch> bun src/live.ts   # twice
```

## Agent seats (ENSIP-25 / ENSIP-26)

`canary.hookwatch.eth` and `trader.hookwatch.eth` are registered directly under
the root (owner: the live wallet). Each seat carries:

| record | value |
| --- | --- |
| `agent-context` | ENSIP-26: what the agent does, its wallet, its mode |
| `agent-endpoint` | `CANARY_AGENT_ENDPOINT` / `TRADER_AGENT_ENDPOINT`, empty when unset |
| `url` | `CANARY_URL` / `TRADER_URL`, default `<HOOKWATCH_URL>/agents/<seat>` |
| `description` | one-line human description |
| `agent-id` | ERC-8004 id (idempotency helper for re-runs) |
| `agent-registration[<registry>][<id>]` | `1`, ENSIP-25 link to the ERC-8004 identity; written in ERC-7930 and plain-address form |
| ETH addr | `CANARY_ADDRESS` / `TRADER_ADDRESS`, default: the live wallet |

The ERC-8004 Identity Registry is
`0x8004A818BFB912233c491871b3d84c89A494BD9e` on Sepolia. The lane probes it on
the fork at run time (`register(string)` then `register()`, via `eth_call`); if
neither works, the seat is still registered and the ENSIP-25 link is skipped
with a printed reason. On the fork `register(string)` works and each seat gets
its own identity; a re-run reads `agent-id` and reuses it. Identity reuse on a
first run scans the registry's `Registered` logs (full history, then the last
200k blocks); if an old identity is not visible on a pruned RPC, pin it with
`CANARY_AGENT_ID` / `TRADER_AGENT_ID` or let the lane register a new one.

Root records: `hookwatch.router` (Hook Radar address), `hookwatch.chain` =
`11155111`, `url`, `description`, and an `agent-context` that explains the
`<hook>.hooks.hookwatch.eth` lookup and the refuse-if-flagged rule.
