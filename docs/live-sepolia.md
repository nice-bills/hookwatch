# Live on Ethereum Sepolia

Deployed 5 Dec 2026 from a testnet-only wallet (`0xA9B480C2694aa3F16cd109FCD2C91aCbf3BC689F`).
Addresses: [deployments/11155111.json](../deployments/11155111.json).

| Contract | Address |
|---|---|
| Hook Radar router (Sourcify exact match) | [0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732](https://sepolia.etherscan.io/address/0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732) |
| Disclosed-fee hook (honest, 0.30%) | [0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044](https://sepolia.etherscan.io/address/0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044) |
| Planted quote-dodging hook (18% hidden take) | [0x191339C561F3cd9e05e71C235859467F3d544044](https://sepolia.etherscan.io/address/0x191339C561F3cd9e05e71C235859467F3d544044) |
| Hook Registry (Sourcify exact match) | [0xc462Ba172F57e8A8a735a4e9DAD296E1C550Bd2d](https://sepolia.etherscan.io/address/0xc462Ba172F57e8A8a735a4e9DAD296E1C550Bd2d) |

## Hook Registry

Inspired by ERC-8004 and applied to Uniswap v4 hooks: a permissionless directory of hooks and their pools. No admin, no owner, no delete; the registrant can only add pools (max 16, each initialized and owned by the hook). Source: [`contracts/src/registry/HookRegistry.sol`](../contracts/src/registry/HookRegistry.sol), 31 tests in [`contracts/test/HookRegistry.t.sol`](../contracts/test/HookRegistry.t.sol). Full guide: [docs/REGISTRY.md](REGISTRY.md).

- Deploy: [tx `0x31a2bd56…`](https://sepolia.etherscan.io/tx/0x31a2bd569c387cfe156e4834dbf3e7d1bcd51d60bad64b7a8d1546c6559b3754).
- Listing "Disclosed 0.30% fee" for [`0xFe0f9f28…0044`](https://sepolia.etherscan.io/address/0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044): [tx `0x7b50976f…`](https://sepolia.etherscan.io/tx/0x7b50976f6da24ac2beb150b08a9ea141ebecac7240344705531492add10471a3).
- Listing "Planted quote-dodger" for [`0x191339C5…0044`](https://sepolia.etherscan.io/address/0x191339C561F3cd9e05e71C235859467F3d544044): [tx `0xef23a072…`](https://sepolia.etherscan.io/tx/0xef23a0727849f89f45f763a0f25ac9ff006f903aafca8e6942b3d0369c55e84f).
- Agents read it with `list_hooks`; `find_route` pulls candidate pools from it as well as from ENS. A listing says a hook exists, not that it is safe. Only the proof record says that.

## Agent run (`cd agents && HOOKWATCH_KEY_FILE=… bun src/demo.ts --live`)

- Canary, Report mode, disclosed-fee hook: quote = settled, clean. [tx](https://sepolia.etherscan.io/tx/0x818fdd04c8b3b94bda88ebceb00c9ed56af6d0eda8553802cb725e3eb0ceb8e0)
- Canary, Report mode, planted hook: 17.99% short, **ShortfallProof #1 on chain**. [tx](https://sepolia.etherscan.io/tx/0xf1c07d972e642465a0dc7e95175a6ee086be0501cba6067579f95a8219ccde37) (first run: proof #0, [tx](https://sepolia.etherscan.io/tx/0x6ca207489fdb726d4f3a9e04faceea3bac98077144e28be00ffb18e29eab62d1))
- Trader, Protect mode: refused the flagged hook, swapped 1 hwUSD through the best clean route, settled exactly as quoted. [tx](https://sepolia.etherscan.io/tx/0xadc54b4616dc46b9459699c7e959f9e20c04da873475ca6c7eada90549e08a09)
- Estimated loss avoided: 0.179 hwETH (quote × worst gap; an estimate, not money saved).

## ENS on Sepolia (ENSv2)

Run: `cd ens && RPC_URL=… HOOKWATCH_KEY_FILE=… bun src/live.ts` (a re-run only writes what changed; once the live resolver below is set, it skips the static keeper sync).

- `hookwatch.eth`: registered, own subregistry; text `hookwatch.router` = the router address. [register tx](https://sepolia.etherscan.io/tx/0x22e6dd99dcba8b97319db8dfacd6693aefe52ae36edae8e4a2bb4fa302935033)
- `hookwatch.pools`: the candidate v4 pools as compact JSON (`label`, `currency0`, `currency1`, `fee`, `tickSpacing`, `hooks`), written by `ens/src/rootLive.ts` (`rootRecords` in `ens/src/seats.ts`) so `find_route` can read the pool list from ENS. [tx](https://sepolia.etherscan.io/tx/0x46b5d8373e77f422be5971f1dd7e625faacb5b447ff0441f6d13ffa454219ff5)
- Every hook has a name: `<hook address>.hooks.hookwatch.eth` with `hookwatch.status`, `hookwatch.clean`, `hookwatch.shortfalls`, `hookwatch.worst-gap-bps`, `hookwatch.last-proof`, `agent-context`.
  - `191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth` → `flagged`
  - `fe0f9f28128bfcbb1f4e3da46a68faa510490044.hooks.hookwatch.eth` → `clean`
- Agent seats: `canary.hookwatch.eth` (ERC-8004 agent 11731) and `trader.hookwatch.eth` (ERC-8004 agent 11732), with ENSIP-26 `agent-context`, ENSIP-25 `agent-registration` and an addr record.
- Second agent run: the trader refused the planted hook **by its ENS name** (`ens+onchain`). [swap tx](https://sepolia.etherscan.io/tx/0x9e40821f5aa94437e2eb62ed976051f7cd8abcff6c83e1fce2a7ede47333f3df)

## Uniswap Trading API cross-check

In `--live` mode the trader also asks Uniswap's Trading API for its own best route, then runs every hook on that route through Hook Radar before trusting it. Key: `UNISWAP_API_KEY`, `UNISWAP_API_KEY_FILE`, or `~/.config/hookwatch/uniswap-api-key` (never printed or logged).

Latest run (proof #4, [planted-hook tx](https://sepolia.etherscan.io/tx/0xd1343fd1c1cf3b88fa1fe85f69e6ae26e52941f38150a9e686b91c30b68be983), [trader swap tx](https://sepolia.etherscan.io/tx/0x5b52a22b408f0751524f695b64bcc52f7b887c4418c6853005fd13f592c6414a)). The route check runs before the trader signs:

- Uniswap's route: 100% through the no-hook pool, 0.99205 hwETH for 1 hwUSD. Hook Radar: every hook on the route is clean (a never-seen hook would read "unverified").
- Hook Radar's trader refused the planted hook by its ENS name and picked the same no-hook pool; its quote matched Uniswap's exactly and the swap settled as quoted.
- Per-pool prices still come from the on-chain V4Quoter: the Trading API returns one best route across all pools, so it cannot price a specific pool.

## Find the safest pool (`find_route`)

`find_route` needs no hook address: the pools come from ENS, each hook's status comes from ENS, and each pool is checked live. Live run on Sepolia, 1 hwETH → hwUSD:

```text
Best pool: no hook, expected out 1001971020230951195.
Pool list: hookwatch.pools on hookwatch.eth + the HookRegistry (2 hook(s)).
Skipped: planted quote-dodging hook — flagged (a normal swap was paid 1799.99 bps less than the quote).
```

- The no-hook pool won on output: it pays more than the hooked pools.
- Disclosed-fee hook: quoted = simulated = `994989129722295523`, so the disclosed 0.30% fee is priced into the quote and no gap appears. Clean.
- Planted hook: a normal swap at the same block paid 1799.99 bps (about 18%) less than its `V4Quoter` quote. Flagged and skipped.
- The live check is a simulation, not the on-chain `ShortfallProof`.

## Hook names computed live (no keeper)

`HookStatusResolver` ([0xb8fc194b…](https://sepolia.etherscan.io/address/0xb8fc194b3912744c5fe21f10e61cf23d114aa996), Sourcify-verified, [deploy tx](https://sepolia.etherscan.io/tx/0x18d2e88f30ab281cc1996f34fda31b6f0beea7b7f5559bed457d8d901f01e0dd)) is an ENSIP-10 wildcard resolver on `hooks.hookwatch.eth`. It answers only direct children of that name, and every `hookwatch.*` record is read from the Hook Radar contract at lookup time. The deploy script checks every answer against the chain before recording it.

- Any address resolves, registered or not: `<any hook hex>.hooks.hookwatch.eth` → `unknown` until Hook Radar has seen a clean guarded swap, then `clean`, or `flagged` after any shortfall.
- `hooks` and the two live hooks point at it (3 `setResolver` txs: [1](https://sepolia.etherscan.io/tx/0xe9491452322ed55de61196f5cb748243b3577a38183478ff01ebe83a4e65640e), [2](https://sepolia.etherscan.io/tx/0xb8edf76102e9c3976e358c6404078ac203d5e5c81072fabc85b820ea36f00c4c), [3](https://sepolia.etherscan.io/tx/0xcd6d3b18debc77dff31d110db717d6eb2ccd79bc170cbf10048627171b4e21e9)). An earlier version (0x13bd420e…) was replaced after review.
- The keeper is now an optional fallback. Run: `cd ens && RPC_URL=… HOOKWATCH_KEY_FILE=… bun src/liveResolver.ts`.

## AI agent endpoint (ENSIP-26)

`hookwatch.eth` now publishes `agent-endpoint = https://hookradar-mcp.onrender.com/mcp` (the read-only Hook Radar MCP server, see docs/MCP.md) and `url = https://hookradar.onrender.com`. Written by `ens/src/rootLive.ts`:
https://sepolia.etherscan.io/tx/0x3fe1b48a61f137771640a260a7b6bbdca1e3edef1b1642cb148a6b8148b68820
