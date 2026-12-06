# Hook Radar

**See if a Uniswap v4 hook paid what it quoted. Proven on chain.**

[Live site](https://hookradar.onrender.com) · [MCP endpoint](https://hookradar-mcp.onrender.com/mcp) · Ethereum Sepolia only

![Hook Radar: live radar of Uniswap v4 hooks](ui/mockups/shots/live-hero-1440.png)

## The problem

A v4 hook can quote one price and pay another. The trader sees a quote, signs, and gets less. The swap event does not show it: a disclosed fee and a hidden skim look the same.

## ENS finds everything

An agent needs no address to start. ENS is the path the whole way down:

1. **The server.** `hookwatch.eth` publishes an ENSIP-26 `agent-endpoint` record that points at the Hook Radar MCP server.
2. **The pools.** `hookwatch.pools` on `hookwatch.eth` lists the candidate v4 pools for the pairs Hook Radar watches.
3. **The hook.** Each pool's hook has a name, `<hook hex>.hooks.hookwatch.eth`, whose `hookwatch.status` is computed live by `HookStatusResolver` when it is read.

So `find_route` reads the pool list from ENS, reads every hook's status from ENS, and only then checks the pools live.

## How it works

- **Checked inside the swap.** Hook Radar pulls the input, asks the canonical `V4Quoter` for a quote at that exact state, swaps, and compares the quote with what the `PoolManager` actually paid.
- **A proof, or a refusal.** Report mode writes a `ShortfallProof` on chain. Protect mode reverts and takes nothing.
- **A name for every hook.** `<hook>.hooks.hookwatch.eth` answers `hookwatch.status` from the router's record when it is read. There is no keeper, and no one can edit the resolver's answer. The name owner (us, on testnet) could repoint the resolver.

## Use it from your AI

```bash
claude mcp add --transport http hookradar https://hookradar-mcp.onrender.com/mcp
```

Then ask: *"Swap 1 hwETH for hwUSD. Find me the safest pool."* `find_route` does not need a hook address: it reads the candidate pools from `hookwatch.pools` on ENS and the Hook Registry, reads each hook's status from its `.hooks.hookwatch.eth` name, and checks each pool live. It drops flagged pools and returns the best safe one with its ENS name. Example answer on Sepolia:

```text
Best pool: no hook, expected out 1001971020230951195.
Pool list: hookwatch.pools on hookwatch.eth + the HookRegistry (2 hook(s)).
Skipped: planted quote-dodging hook — flagged (a normal swap was paid 1799.99 bps less than the quote).
```

The server has seven read-only tools (`list_hooks`, `find_route`, `check_hook`, `safe_quote`, `get_proof`, `recent_proofs`, `about`) and a `before_swap` prompt. `list_hooks` is the hook directory, built from the Hook Registry below. `check_hook` reads one hook by address or ENS name. `safe_quote` and `find_route` also check each pool live: Uniswap's `V4Quoter` quote vs a simulated ordinary swap at one block, flagged if the swap is paid more than 0.1 bps less. It is a simulation, not the on-chain proof. `find_route` on `chain=base` takes its route from Uniswap's Trading API and needs `UNISWAP_API_KEY`. Claude.ai, ChatGPT, Cursor and local stdio setup: [docs/MCP.md](docs/MCP.md).

## Live proof on Sepolia

| Contract | Address |
|---|---|
| Hook Radar router | [`0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732`](https://sepolia.etherscan.io/address/0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732) |
| `HookStatusResolver` (ENSv2 wildcard) | [`0xb8fc194b3912744c5fe21f10e61cf23d114aa996`](https://sepolia.etherscan.io/address/0xb8fc194b3912744c5fe21f10e61cf23d114aa996) |

Proof #4: the planted hook paid **82.00% of its own quote (17.99% short)** — [proof tx](https://sepolia.etherscan.io/tx/0xd1343fd1c1cf3b88fa1fe85f69e6ae26e52941f38150a9e686b91c30b68be983). The trader read the hook's ENS name, refused it, and swapped through a clean pool at the quoted amount — [swap tx](https://sepolia.etherscan.io/tx/0x5b52a22b408f0751524f695b64bcc52f7b887c4418c6853005fd13f592c6414a). Full run, ENS records and deploy txs: [docs/live-sepolia.md](docs/live-sepolia.md).

## Base scan

**Of 159 hooks with real trades on Base, 0 made the pool itself pay less than quoted, 72 settled clean at pool level, 87 could not be checked.**

This is a replay of 476 real swaps against `V4Quoter`, not an on-chain proof. It is information, not proof. Method, caveats and per-hook table: [docs/base-scan.md](docs/base-scan.md).

## Uniswap

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Uniswap/brand-assets/main/Uniswap%20Brand%20Assets/Uniswap_horizontallogo_white.svg">
  <img src="https://raw.githubusercontent.com/Uniswap/brand-assets/main/Uniswap%20Brand%20Assets/Uniswap_horizontallogo_black.svg" alt="Uniswap" height="28">
</picture>

- **v4 is the product.** Hook Radar routes real swaps through the canonical Sepolia `PoolManager` (`0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`) and two live hooked pools. It is not a generic price checker with a v4 label.
- **`V4Quoter` defines "quoted".** The comparison uses the canonical quoter (`0x68aFa8b853cAa7a2D40B0F6AEE5C4DbC147C8244`) at the exact pre-swap state, so an honest hook's fee is already in the quote. A gap can only come from the hook behaving differently in the swap ([`contracts/test/ProofDefinition.t.sol`](contracts/test/ProofDefinition.t.sol)).
- **Trading API route cross-check.** Before the trader signs, it asks Uniswap's Trading API for its best route and runs every hook on that route through Hook Radar ([`agents/src/quote.ts`](agents/src/quote.ts), [`agents/src/agentB.ts`](agents/src/agentB.ts)). The API key is never printed or logged.
- **Per-pool prices stay on chain.** The Trading API returns one best route across pools, so it cannot price a specific pool; `V4Quoter` does that ([`agents/src/quote.ts`](agents/src/quote.ts)).

## ENS

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://ens.domains/assets/brand/logo/ens-logo-White.svg">
  <img src="https://ens.domains/assets/brand/logo/ens-logo-Blue.svg" alt="ENS" height="28">
</picture>

- **`hookwatch.eth` lives on ENSv2 (Sepolia)**, with its own subregistry: [app.ens.domains/hookwatch.eth](https://sepolia.app.ens.domains/hookwatch.eth).
- **Every hook has a name.** `191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth` reads `flagged`; `fe0f9f28128bfcbb1f4e3da46a68faa510490044.hooks.hookwatch.eth` reads `clean`.
- **The answer is computed, not copied.** [`HookStatusResolver`](contracts/src/ens/HookStatusResolver.sol) is an ENSIP-10 wildcard resolver with no owner and no storage writes. It reads the router on every lookup, so no one can edit the resolver's answer; the name owner could repoint the resolver ([`ens/src/liveResolver.ts`](ens/src/liveResolver.ts)).
- **Agent seats.** `canary.hookwatch.eth` and `trader.hookwatch.eth` publish ENSIP-26 `agent-context`, ENSIP-25 `agent-registration` and links to ERC-8004 agents 11731 and 11732 ([`ens/src/seats.ts`](ens/src/seats.ts)).
- **The name changes what an agent does.** The trader refuses flagged hooks by ENS name, and the SDK merges the ENS answer with the on-chain record ([`sdk/src/check.ts`](sdk/src/check.ts)). A plain ENS client can read the same records with no Hook Radar code ([docs/INTEGRATE.md](docs/INTEGRATE.md)).
- **The pool list is a record too.** `hookwatch.pools` on `hookwatch.eth` holds the candidate pools as compact JSON (`label`, `currency0`, `currency1`, `fee`, `tickSpacing`, `hooks`). It is a plain text record the owner writes. `find_route` reads its pool list from ENS and the Hook Registry ([`ens/src/records.ts`](ens/src/records.ts)).

## Hook Registry

Anyone can list a v4 hook in the [Hook Registry](docs/REGISTRY.md), live on Sepolia at [`0xc462Ba172F57e8A8a735a4e9DAD296E1C550Bd2d`](https://sepolia.etherscan.io/address/0xc462Ba172F57e8A8a735a4e9DAD296E1C550Bd2d). It takes ERC-8004's idea and applies it to hooks: an entry is the hook's identity, its ENS name is the same identity, and its proof record is its reputation. No admin, no delete, no curation.

Listing earns no trust. Anyone can list any hook; trust comes only from the on-chain `ShortfallProof` record. Agents browse the registry with `list_hooks`, and `find_route` ranks hooks with a clean record above hooks that only passed a live check.

## Repo map

- [`contracts/`](contracts/) — `HookWatch` router, `HookStatusResolver`, `HookRegistry`, test hooks, red-team hooks (Solidity).
- [`agents/`](agents/) — canary and trader demo agents (TypeScript, viem).
- [`ens/`](ens/) — ENSv2 setup, live resolver wiring, hook names, agent seats.
- [`forensics/`](forensics/) — Base replay scanner: `V4Quoter` vs real settlement.
- [`sdk/`](sdk/) — `@hookwatch/sdk` and the `hookwatch` CLI.
- [`mcp/`](mcp/) — read-only MCP server, HTTP and stdio.
- [`ui/`](ui/) — marketing site and screenshots in `ui/mockups/shots/`.
- [`scripts/`](scripts/) — `e2e.sh`, the full local fork run.
- [`docs/`](docs/) — architecture, live deploys, registry, Base scan, integration, MCP.
- [`deployments/`](deployments/) and [`config/`](config/) — Sepolia addresses and chain config.

Build outputs (`out*/`, `cache*/`, `broadcast/`, `logs/`, `lib/`) are generated or vendored.

## Tests

```bash
export PATH="$HOME/.foundry/bin:$PATH"
forge test                    # 69 passed
(cd agents && bun test)       # 56 passed
(cd ens && bun test)          # 49 passed (needs the Sepolia fork RPC in config/sepolia.json)
(cd sdk && bun test)          # 19 passed, 2 skipped
(cd forensics && bun test)    # 71 passed
(cd mcp && bun test)          # 100+ passed
./scripts/e2e.sh              # full local run: deploy -> agents -> ENS -> lookup
```

## Honest limits

- **Sepolia only.** ENSv2 is Sepolia-only, and there is no mainnet deployment. The SDK refuses chain 1.
- **"Clean" is history, not a guarantee.** It means clean on trades through Hook Radar. A hook can treat other routers differently. The red team found 6 evasive hooks, 2 caught and 4 priced into the quote ([docs/redteam.md](docs/redteam.md)).
- **The demo agents are rule-based on purpose.** The AI side is the MCP tool. A model should not be able to talk itself into a flagged swap.
