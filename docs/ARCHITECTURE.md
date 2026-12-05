# Hook Radar: architecture (frozen by the project manager)

**Pitch:** a Uniswap v4 hook can quote one price and pay another. 0x's Sept 2026 study labelled 54% of 84,163 v4 hooks malicious. Hook Radar is a swap router that proves, in the same transaction, whether a hooked pool paid what the official v4 Quoter promised at identical state, and keeps a public on-chain record per hook. Agents check that record (directly or through the hook's ENS name) before routing.

**Proof definition (proven in `contracts/test/ProofDefinition.t.sol`):**
- quoted = canonical V4Quoter output at the exact pre-swap state.
- settled = output the trader actually got (from the PoolManager BalanceDelta).
- An honest hook with a disclosed fee: quoted == settled (the Quoter runs the real hook code).
- A malicious hook that behaves differently when the Quoter simulates: settled < quoted. That gap cannot be price movement or MEV: the input is pulled before the quote, so no outside code runs between quote and swap, and a reentrancy lock blocks nested calls.

### What the proof does and does not say
- It proves: "this hook paid Hook Radar less than its own quote, at identical state." That is not proof of intent.
- Clean means clean on trades through Hook Radar. A hook can treat other routers differently; route through Hook Radar in Protect mode to get the guarantee.
- The reverse also happens: an honest hook with per-router fees or an allowlist can be flagged, because the quote runs with the Quoter as sender.
- No reporter bond or verifier network: an earlier design needed them to stop false after-the-fact reports. Here the router itself measures quote and payout in the same transaction and records `trader = msg.sender`, so there is no report to dispute and nothing to bond against.
- Clean is not "fair price". A hook can overcharge in both quote and swap; the price guard is `minOut`.
- A hook that makes the quote revert makes the swap revert: no loss, but no record either.
- Hook Radar catches **hidden** fees: the hook charges more than its own quote. **Visible** fees (charged identically in quote and swap, including input-side `beforeSwap` takes, block-based or `tx.origin`-based fees) are priced into the quote, so they are not a shortfall; the trader's best-quote routing and `minOut` handle them. See docs/redteam.md: 6 evasive hooks, 2 caught, 4 priced into the quote.
- Clean-trade counts are cheap to inflate, so agents never rank by them; flagged pools are refused and the best quote wins.
- The Swap event amount minus settled is the "hook take". It flags honest fees too, so it is information only, never proof.

**Chain:** everything on Ethereum Sepolia (11155111). Addresses in `config/sepolia.json`.

**Components and owners (lanes):**
| Lane | Owns (only edit these paths) |
|---|---|
| contracts | `contracts/src/HookWatch.sol`, `contracts/test/HookWatch.t.sol`, `contracts/test/mocks/` |
| deploy | `contracts/script/`, `contracts/test/Deploy.t.sol`, `deployments/` |
| forensics | `forensics/` (TypeScript, viem) |
| agents | `agents/` (TypeScript, viem) |
| ens | `ens/` (TypeScript, viem; Solidity under `ens/contracts/` if needed) |

**Shared, frozen (do not edit):** `contracts/src/interfaces/IHookWatch.sol`, `contracts/src/TakeHooks.sol`, `config/sepolia.json`, `foundry.toml`, this file.

**Known limit (write it in the README later):** a hook could also behave honestly for the Hook Radar router's address, so "clean" means "clean when swapped through Hook Radar". The forensics replay covers trades through other routers.

**Rules for every worker:**
- Never run git. Never push, publish, deploy to a public network, or use a private key from anywhere. Local anvil only (anvil's default test keys are fine on anvil).
- Do not read or copy other teams' hackathon code. Use official docs and the libraries in `lib/`.
- Foundry is at `~/.foundry/bin` (add to PATH). Use your own build dirs: `forge build --out out-<lane> --cache-path cache-<lane>`.
- TypeScript: use `bun` (installed) and viem. Each TS lane has its own `package.json` inside its folder.
- Finish with: the acceptance command from your brief passing, and a short `<lane>/NOTES.md` (or `docs/lanes/<lane>-notes.md` for Solidity lanes) listing what works, what does not, and how to run it.

## Hook names are computed live

`<hook>.hooks.hookwatch.eth` records no longer need a keeper to copy them from the router. `contracts/src/ens/HookStatusResolver.sol` is an ENSIP-10 wildcard resolver whose only state is the immutable Hook Radar address. On every read it takes the first DNS label as a 40-hex hook address and answers:

| key | source |
| --- | --- |
| `hookwatch.status` | `flagged` if `isFlagged(hook)`, `clean` if `cleanTrades > 0`, otherwise `unknown` (never seen = not vouched for) |
| `hookwatch.clean` | `record(hook).cleanTrades` |
| `hookwatch.shortfalls` | `record(hook).shortfalls` |
| `hookwatch.worst-gap-bps` | `record(hook).worstGapBps` |
| `hookwatch.last-proof` | newest `proof(i).hook == hook`, scanning at most 128 ids back from `proofCount()`; `""` when none |
| `agent-context` | the live numbers in words, including the "clean means clean through Hook Radar" limit |

`addr(node)` returns the hook address; every other selector and non-hook label returns empty bytes. The resolver has no owner and writes no storage.

Two ENSv2 entries must point at it, because a per-name resolver shadows its parent:
- the `hooks` label in the hooks registry — this is the wildcard for hook addresses that were never registered as subnames;
- every already-registered hook label.

`ens/src/liveResolver.ts` does both idempotently and verifies the result through the Universal Resolver. Live mode reads `HOOKWATCH_KEY_FILE` and refuses any chain except Sepolia (11155111). `--fork` is the anvil path used by the spike and tests: it impersonates the recorded owner and can run one guarded swap to show the ENS answer change with no keeper. The old keeper (`ens/src/keeper.ts`) still works as an optional fallback that writes static records, but it is no longer required.

