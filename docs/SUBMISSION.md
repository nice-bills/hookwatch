# ETHGlobal Agentic Markets — submission pack

Deadline: **Sun 6 Dec 2026, 17:00 UTC**. Everything below is written to paste into the form.

## Project

**Project name:** Hook Radar

**Short description (87 chars):**

> See if a Uniswap v4 hook paid what it quoted. On-chain proofs and ENS names for agents.

**Long description:**

A Uniswap v4 hook can quote one price and pay another. The trader signs the quote and receives less, and the swap event cannot tell the difference between a disclosed fee and a hidden skim. Hook Radar makes that difference measurable, then makes the answer usable by an agent.

On every guarded swap, the Hook Radar router pulls the input, asks the canonical `V4Quoter` for a quote at that exact state, executes the swap, and compares the quote with what the `PoolManager` actually paid. If the hook paid less, Report mode writes a `ShortfallProof` on chain; Protect mode reverts with `Shortfall` and the trader keeps the input. The same transaction produces the evidence, so there is no report to dispute and no keeper to trust.

Each hook also gets an ENS name, `<hook>.hooks.hookwatch.eth`. Its `hookwatch.status` record is computed by a wildcard resolver that reads the router at lookup time. No owner, no storage writes, nothing to edit. An AI agent can check that name before routing; our trader does, and walks away from flagged hooks.

Hooks also need a place to be found. The Hook Registry is "ERC-8004, but for Uniswap v4 hooks": anyone can list a hook and the pools it owns, with no admin, no delete, and no curation. The entry is identity, Hook Radar's proof record is reputation, and the in-swap check is validation. Listing earns no trust — a listed stranger is still a stranger — but it gives an agent a directory to start from: `list_hooks`.

ENS is also how an agent finds Hook Radar in the first place. `hookwatch.eth` publishes an ENSIP-26 `agent-endpoint` record pointing at the MCP server. `find_route` then reads the candidate pools from `hookwatch.pools` on the same name, reads each hook's status from its `.hooks.hookwatch.eth` name, and returns the safest pool. Any agent needs no address to start, only the name.

It is live on Ethereum Sepolia. Proof #4 shows a planted hook paying 82.00% of its own quote (17.99% short), with the trader refusing the same hook by its ENS name and settling a clean pool at the quoted amount. We also replayed 476 real Base swaps: of 159 hooks with real trades, 0 made the pool itself pay less than quoted, 72 settled clean at pool level, and 87 could not be checked. That last number is in the headline on purpose. The Base scan is information, not proof.

The AI side is a read-only MCP server, so Claude, ChatGPT or Cursor can check a hook before a swap. `find_route` takes only the token pair and amount: it reads the candidate pools from ENS (`hookwatch.pools` on `hookwatch.eth`), reads each hook's status from its own ENS name (`<hex>.hooks.hookwatch.eth`, computed live by `HookStatusResolver`), checks each pool live, and returns the safest pool. In the live Sepolia run it refused the planted hook (a normal swap was paid 1799.99 bps less than the quote) and picked the no-hook pool. `safe_quote` does the same live check on Uniswap's own route: it asks `V4Quoter` for a quote, simulates the same swap as an ordinary caller at one pinned block, and compares, so a hook with no record gets an answer instead of "unknown". The two demo agents are rule-based on purpose: a language model should not be able to talk itself into a flagged hook.

## How it's made

- **Contracts (Solidity, Foundry).** `contracts/src/HookWatch.sol` implements the guarded swap: pull input, reentrancy-locked quote via `V4Quoter`, unlock callback, compare `BalanceDelta` settlement with the quote, then record or revert. Interface: `contracts/src/interfaces/IHookWatch.sol`. The proof definition is tested in `contracts/test/ProofDefinition.t.sol`; evasive hooks are in `contracts/src/redteam/` and `contracts/test/RedTeam.t.sol`.
- **ENS (Solidity + TypeScript).** `contracts/src/ens/HookStatusResolver.sol` is an ENSIP-10 wildcard resolver whose only state is the Hook Radar address. `ens/src/liveResolver.ts` deploys and wires it, and points both `hooks.hookwatch.eth` and each registered hook label at it. `ens/src/seats.ts` writes the `canary` and `trader` seats with ENSIP-26 `agent-context`, ENSIP-25 `agent-registration` and ERC-8004 links.
- **Agents (TypeScript, viem).** `agents/src/agentA.ts` is the canary (Report mode); `agents/src/agentB.ts` is the trader (Protect mode). `agents/src/quote.ts` reads per-pool quotes from `V4Quoter` and asks Uniswap's Trading API for its own route; every hook on that route is checked before the trader signs. ENS lookups live in `agents/src/ens.ts`.
- **Forensics (TypeScript, viem).** `forensics/src/scan-wide.ts` and `forensics/src/replay.ts` replayed 75,000 Base blocks and 476 sampled swaps against `V4Quoter`, separating pool-level settlement from what the user received.
- **SDK and MCP.** `sdk/src/` wraps check, guarded swap and proof reads, with a CLI at `sdk/bin/hookwatch.ts`. `mcp/src/server.ts` and `mcp/src/tools.ts` expose `list_hooks`, `find_route`, `check_hook`, `safe_quote`, `get_proof`, `recent_proofs` and `about` over Streamable HTTP and stdio. `list_hooks` (`mcp/src/list-hooks.ts`) reads the Hook Registry and ENS: name, description, registrant, pool count, ENS reputation and the hook's decoded v4 permission bits. `find_route` (`mcp/src/find-route.ts`) takes only the token pair and amount, reads the pools from `hookwatch.pools` and the registry, reads each hook's status from ENS, then simulates a swap in every pool at one pinned block and returns the best unflagged one. `safe_quote` quotes a real route with the Trading API, then checks every hooked step the same way: `V4Quoter` quote vs a simulated ordinary swap, flagged if the swap is paid more than 0.1 bps less.
- **Site.** `ui/site/` is the live lookup and product page; `ui/mockups/shots/` holds the screenshots.
- **Hosting.** The site and the MCP server run as two free Render web services. No keys are held by the MCP server; it is read-only.

## Sponsor prize: Uniswap

Hook Radar is built on Uniswap v4 end to end, not wrapped around it.

- **Real v4 pools.** The live router is [`0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732`](https://sepolia.etherscan.io/address/0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732) on the canonical Sepolia `PoolManager` [`0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`](https://sepolia.etherscan.io/address/0xE03A1074c86CFeDd5C142C4F04F1a1536e203543). We deployed an honest 0.30% hook and a planted 18% quote-dodging hook, with seeded pools, to test the claim on a real chain (`contracts/script/Deploy.s.sol`, `deployments/11155111.json`).
- **`V4Quoter` is the definition of the quote.** The comparison uses the canonical quoter [`0x68aFa8b853cAa7a2D40B0F6AEE5C4DbC147C8244`](https://sepolia.etherscan.io/address/0x68aFa8b853cAa7a2D40B0F6AEE5C4DbC147C8244) at the exact pre-swap state. Because the quoter runs the real hook code, an honest hook's disclosed fee is already priced in. The proof only fires when the hook behaves differently in the swap (`contracts/test/ProofDefinition.t.sol`).
- **Trading API cross-check.** Before signing, the trader asks Uniswap's Trading API for its best route and refuses if any hook on that route is flagged (`agents/src/quote.ts`, `agents/src/agentB.ts`). In the live run, Uniswap's route went 100% through the no-hook pool; Hook Radar picked the same pool and its quote matched exactly.
- **Per-pool pricing stays on chain.** The Trading API returns one best route across pools, so it cannot price a specific pool. `V4Quoter` does that. Both are used for what they are good at.
- **A directory for hooks, not just a checker.** The Hook Registry ([`0xc462Ba172F57e8A8a735a4e9DAD296E1C550Bd2d`](https://sepolia.etherscan.io/address/0xc462Ba172F57e8A8a735a4e9DAD296E1C550Bd2d)) is a permissionless on-chain list of hooks and their pools: no admin, no delete, and every attached pool checked against the canonical `PoolManager`. An agent can find a hook there and read its proof record before routing ([`docs/REGISTRY.md`](REGISTRY.md)).
- **Feedback.** The frictions we hit, including the missing post-hook settlement event and routing's treatment of return-delta hooks, are written up in [`FEEDBACK.md`](../FEEDBACK.md).

Evidence: proof #4 paid 82.00% of its own quote — [proof tx](https://sepolia.etherscan.io/tx/0xd1343fd1c1cf3b88fa1fe85f69e6ae26e52941f38150a9e686b91c30b68be983), [trader swap tx](https://sepolia.etherscan.io/tx/0x5b52a22b408f0751524f695b64bcc52f7b887c4418c6853005fd13f592c6414a). Full deploy and run: [`docs/live-sepolia.md`](live-sepolia.md).

## Sponsor prize: ENS

ENS is the read path, not a badge on the site. It is also the discovery path, end to end: an agent that knows only the name `hookwatch.eth` can find the server, find the pools, and judge every hook.

1. **Find the server.** `hookwatch.eth` publishes an ENSIP-26 `agent-endpoint` record. An agent reads it and gets the Hook Radar MCP URL. No directory, no hard-coded endpoint.
2. **Find the pools.** `hookwatch.pools` on `hookwatch.eth` is a compact JSON list of the candidate v4 pools (`label`, `currency0`, `currency1`, `fee`, `tickSpacing`, `hooks`). `find_route` reads it and filters by the token pair.
3. **Judge each hook.** Every pool's hook has a name, `<hook hex>.hooks.hookwatch.eth`, whose `hookwatch.status` is computed live by `HookStatusResolver`. Flagged pools are dropped before any swap is built.

- **`hookwatch.eth` on ENSv2 (Sepolia)**, with its own subregistry: [sepolia.app.ens.domains/hookwatch.eth](https://sepolia.app.ens.domains/hookwatch.eth). Registered in [tx `0x22e6dd99…`](https://sepolia.etherscan.io/tx/0x22e6dd99dcba8b97319db8dfacd6693aefe52ae36edae8e4a2bb4fa302935033).
- **A name for every hook.** `<hook hex>.hooks.hookwatch.eth` answers `hookwatch.status`, `hookwatch.clean`, `hookwatch.shortfalls`, `hookwatch.worst-gap-bps`, `hookwatch.last-proof` and an ENSIP-26 `agent-context`. The flagged and clean examples resolve today: `191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth` → `flagged`; `fe0f9f28128bfcbb1f4e3da46a68faa510490044.hooks.hookwatch.eth` → `clean`.
- **The name is the registry entry.** The Hook Registry gives each listed hook its identity on chain; the same hook's `.hooks.hookwatch.eth` name carries its reputation as five computed records. Both are live for the two listed hooks: the disclosed-fee hook and the planted quote-dodger. Identity is on chain, reputation is read through ENS, and neither can be edited.
- **Computed live, no keeper.** [`contracts/src/ens/HookStatusResolver.sol`](../contracts/src/ens/HookStatusResolver.sol) is an ENSIP-10 wildcard resolver deployed at [`0xb8fc194b3912744c5fe21f10e61cf23d114aa996`](https://sepolia.etherscan.io/address/0xb8fc194b3912744c5fe21f10e61cf23d114aa996). It has no owner and writes no storage; every read goes to the router. `ens/src/liveResolver.ts` points the `hooks` registry and each registered hook label at it.
- **Agent seats.** `canary.hookwatch.eth` (ERC-8004 agent 11731) and `trader.hookwatch.eth` (ERC-8004 agent 11732) publish ENSIP-26 `agent-context`, ENSIP-25 `agent-registration` and an address record (`ens/src/seats.ts`). The trader refuses flagged hooks by ENS name, and the SDK merges ENS with the on-chain record (`sdk/src/check.ts`).
- **Any ENS client works.** No Hook Radar code is needed to read the status; [`docs/INTEGRATE.md`](INTEGRATE.md) shows the five-line `viem` lookup through the Universal Resolver. The MCP tools read the same names: `check_hook` in `mcp/src/tools.ts`, `find_route` in `mcp/src/find-route.ts` (pools from `hookwatch.pools`, status per hook from `.hooks.hookwatch.eth`).

Evidence: resolver deploy [tx `0x18d2e88f…`](https://sepolia.etherscan.io/tx/0x18d2e88f30ab281cc1996f34fda31b6f0beea7b7f5559bed457d8d901f01e0dd), three `setResolver` txs in [`docs/live-sepolia.md`](live-sepolia.md#hook-names-computed-live-no-keeper), and the trader refusing the planted hook by its ENS name — [swap tx `0x9e40821f…`](https://sepolia.etherscan.io/tx/0x9e40821f5aa94437e2eb62ed976051f7cd8abcff6c83e1fce2a7ede47333f3df).

## Demo video script (2:42)

Record at 1080p or 1440p, 30 fps. Black background, lime `#a3ff4f` captions. No music under voiceover.

| Time | Picture | Action / voiceover |
|---|---|---|
| 0:00–0:12 | Site hero, full screen. The headline lands word by word. | **VO:** "A Uniswap v4 hook can quote one price and pay another. Hook Radar proves which one happened." Cut to the lime Look up button. |
| 0:12–0:38 | Lookup screen. Type `191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth`, press Check. Result: **FLAGGED**, proof #4, quoted vs paid bar. | **VO:** "This hook's own quote said one thing. The swap paid 82% of it. That is proof number four, written by the router in the same transaction." Click the proof tx link, let Etherscan show `ShortfallProof`. |
| 0:38–1:06 | Claude Code terminal. The MCP server is already added. Prompt: "Swap 1 hwETH for hwUSD — find me the safest pool." Claude calls `find_route`. The answer lists the pools by ENS name, skips the planted quote-dodging hook as **flagged** (~18% short), and picks the no-hook pool. | **VO:** "No hook address, no pool id. Claude asks ENS which pools exist, reads each hook's own ENS name for its status, and refuses the one that pays eighteen percent less than its own quote. Then it picks the pool that pays the most of the safe ones." |
| 1:06–1:14 | Hook Explorer: the registry list, two hooks, each with its name and ENS status. | **VO:** "The registry lists hooks and their pools. Anyone can list one. The proof record is what earns trust." |
| 1:14–1:52 | Etherscan tabs, cursor-led. Proof #1 (`0xf1c07d97…`), then proof #4 (`0xd1343fd1…`), then the trader swap (`0x5b52a22b…`). Show `quoted`, `settled`, `gapBps` in the event. | **VO:** "Our canary trades in Report mode and files the proof. Our trader reads the name in Protect mode, refuses the hook, and settles a clean pool at the quoted amount." |
| 1:52–2:18 | Site stat strip ("Base hooks that shorted"), then cut to `docs/base-scan.md` headline, then the per-hook table scrolling. | **VO:** "We also replayed 476 real Base swaps. Of 159 hooks with real trades, zero made the pool itself pay less than quoted. Seventy-two settled clean. Eighty-seven could not be checked. We put that number in the headline, because the scan is information, not proof." |
| 2:18–2:42 | Black card: Hook Radar wordmark, `hookwatch-2fnt.onrender.com`, the MCP URL, `hookwatch.eth`. Then the repo map or a final shot of the site. | **VO:** "Hook Radar. See if a v4 hook paid what it quoted. Live on Sepolia, one MCP call away." |

## YouTube

**Title (56 chars):**

> Hook Radar: did your Uniswap v4 hook pay what it quoted?

**Description:**

```text
A Uniswap v4 hook can quote one price and pay another. Hook Radar checks the quote against what the pool actually paid, in the same transaction, and writes a proof on chain when the hook shorts the trader. Every hook also gets an ENS name whose status is computed live, so an AI agent can check it before routing.

Live site: https://hookwatch-2fnt.onrender.com
MCP endpoint: https://hookradar-mcp.onrender.com/mcp
Claude Code: claude mcp add --transport http hookradar https://hookradar-mcp.onrender.com/mcp
Router (Sepolia): https://sepolia.etherscan.io/address/0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732
ENS: https://sepolia.app.ens.domains/hookwatch.eth

Chapters
0:00 The problem: a hook can pay less than it quoted
0:12 Look up a flagged hook and see proof #4
0:38 Claude asks for the safest pool and refuses the planted hook
1:14 The agent run: canary proof, trader swap
1:52 The Base scan: 159 hooks, 0 pool-level shortfalls, 87 unchecked
2:18 What Hook Radar is and where to find it

Built for ETHGlobal Agentic Markets with Uniswap v4 (hooks, V4Quoter, Trading API route cross-check, Hook Registry) and ENS (ENSv2, HookStatusResolver wildcard names, ENSIP-26 agent seats with ERC-8004 links). Testnet only: Ethereum Sepolia. "Clean" means clean on trades through Hook Radar, not a guarantee. The Base scan is information, not proof.

Code: add the public GitHub URL before publishing.
```

**Thumbnail concept:**

Black `#000000` background. One giant lime `#a3ff4f` line: **DID IT PAY?** (3 words, heavy sans, tight tracking). Under it, a thin lime quote bar at full width and a shorter paid bar beneath it, with the gap marked in white. Small Hook Radar wordmark bottom-left. No faces, no screenshots, no other colours.

## Before submitting

- [ ] Add the public GitHub repo URL to the YouTube description and the ETHGlobal form.
- [ ] Add the uploaded YouTube URL to the form.
- [ ] Confirm the demo video is 2:30–3:00 and that every number on screen matches this file.
