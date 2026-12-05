# Live on Ethereum Sepolia

Deployed 5 Dec 2026 from a testnet-only wallet (`0xA9B480C2694aa3F16cd109FCD2C91aCbf3BC689F`).
Addresses: [deployments/11155111.json](../deployments/11155111.json).

| Contract | Address |
|---|---|
| HookWatch router (Sourcify exact match) | [0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732](https://sepolia.etherscan.io/address/0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732) |
| Disclosed-fee hook (honest, 0.30%) | [0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044](https://sepolia.etherscan.io/address/0xFe0f9f28128bFcbb1f4E3da46A68Faa510490044) |
| Planted quote-dodging hook (18% hidden take) | [0x191339C561F3cd9e05e71C235859467F3d544044](https://sepolia.etherscan.io/address/0x191339C561F3cd9e05e71C235859467F3d544044) |

## Agent run (`cd agents && HOOKWATCH_KEY_FILE=… bun src/demo.ts --live`)

- Canary, Report mode, disclosed-fee hook: quote = settled, clean. [tx](https://sepolia.etherscan.io/tx/0x818fdd04c8b3b94bda88ebceb00c9ed56af6d0eda8553802cb725e3eb0ceb8e0)
- Canary, Report mode, planted hook: 17.99% short, **ShortfallProof #1 on chain**. [tx](https://sepolia.etherscan.io/tx/0xf1c07d972e642465a0dc7e95175a6ee086be0501cba6067579f95a8219ccde37) (first run: proof #0, [tx](https://sepolia.etherscan.io/tx/0x6ca207489fdb726d4f3a9e04faceea3bac98077144e28be00ffb18e29eab62d1))
- Trader, Protect mode: refused the flagged hook, swapped 1 hwUSD through the best clean route, settled exactly as quoted. [tx](https://sepolia.etherscan.io/tx/0xadc54b4616dc46b9459699c7e959f9e20c04da873475ca6c7eada90549e08a09)
- Estimated loss avoided: 0.179 hwETH (quote × worst gap; an estimate, not money saved).

## ENS on Sepolia (ENSv2)

Run: `cd ens && RPC_URL=… HOOKWATCH_KEY_FILE=… bun src/live.ts` (a re-run only writes what changed; once the live resolver below is set, it skips the static keeper sync).

- `hookwatch.eth`: registered, own subregistry; text `hookwatch.router` = the router address. [register tx](https://sepolia.etherscan.io/tx/0x22e6dd99dcba8b97319db8dfacd6693aefe52ae36edae8e4a2bb4fa302935033)
- Every hook has a name: `<hook address>.hooks.hookwatch.eth` with `hookwatch.status`, `hookwatch.clean`, `hookwatch.shortfalls`, `hookwatch.worst-gap-bps`, `hookwatch.last-proof`, `agent-context`.
  - `191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth` → `flagged`
  - `fe0f9f28128bfcbb1f4e3da46a68faa510490044.hooks.hookwatch.eth` → `clean`
- Agent seats: `canary.hookwatch.eth` (ERC-8004 agent 11731) and `trader.hookwatch.eth` (ERC-8004 agent 11732), with ENSIP-26 `agent-context`, ENSIP-25 `agent-registration` and an addr record.
- Second agent run: the trader refused the planted hook **by its ENS name** (`ens+onchain`). [swap tx](https://sepolia.etherscan.io/tx/0x9e40821f5aa94437e2eb62ed976051f7cd8abcff6c83e1fce2a7ede47333f3df)

## Uniswap Trading API cross-check

In `--live` mode the trader also asks Uniswap's Trading API for its own best route, then runs every hook on that route through Hook Watch before trusting it. Key: `UNISWAP_API_KEY`, `UNISWAP_API_KEY_FILE`, or `~/.config/hookwatch/uniswap-api-key` (never printed or logged).

Third run (proof #3, [planted-hook tx](https://sepolia.etherscan.io/tx/0xc730c689846575621c132650b1f75619fd5ff536d45a0ede871cc509776378a6), [trader swap tx](https://sepolia.etherscan.io/tx/0xcd3456be2d70c677b59f7574555bafdc5c6d61e9bd0d08a3b642ea1868122827)):

- Uniswap's route: 100% through the no-hook pool, 0.99205 hwETH for 1 hwUSD. Hook Watch: every hook on the route is clean.
- Hook Watch's own clean route (disclosed-fee hook pool): 0.99303 hwETH, about 0.001 hwETH better than Uniswap's.
- Per-pool prices still come from the on-chain V4Quoter: the Trading API returns one best route across all pools, so it cannot price a specific pool.
- ENS mirror re-synced after the run: [disclosed-fee](https://sepolia.etherscan.io/tx/0xc31a95beebdcd140a777edba6033f04d36266e4a143a239008c44153ca9ea13f), [planted](https://sepolia.etherscan.io/tx/0x1a73498009ea50d591b45ecece22b491f857dd9356aa6169f5ff68307c7c29dd).

## Hook names computed live (no keeper)

`HookStatusResolver` ([0x13bd420e…](https://sepolia.etherscan.io/address/0x13bd420ead2b0be90199c1e686db3eaa2999e469), [deploy tx](https://sepolia.etherscan.io/tx/0x926d20da5255853cd259454248be2624cb62b3846363a7e21d416ab009708aa4)) is an ENSIP-10 wildcard resolver on `hooks.hookwatch.eth`. Every `hookwatch.*` record is read from the HookWatch contract at lookup time.

- Any address resolves, registered or not: `<any hook hex>.hooks.hookwatch.eth` → `unknown` until Hook Watch has seen a clean guarded swap, then `clean`, or `flagged` after any shortfall.
- The two live hooks were repointed to it (3 `setResolver` txs: [1](https://sepolia.etherscan.io/tx/0x846fdc93401b0bd20fbffea98a1ce9b892b34115c969f48ef59f7b2fa5a3ea81), [2](https://sepolia.etherscan.io/tx/0xdca6353f9033a1714dc2b66576c69573741487ed1d93102028ba109665fd77ee), [3](https://sepolia.etherscan.io/tx/0x084c34395526518744f75bcab719583a3ea10ee1f942adc76be042a1e2ffe6c4)).
- The keeper is now an optional fallback. Run: `cd ens && RPC_URL=… HOOKWATCH_KEY_FILE=… bun src/liveResolver.ts`.
