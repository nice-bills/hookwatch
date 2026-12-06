# Hook Radar MCP server

Hook Radar is a read-only [MCP](https://modelcontextprotocol.io) server that lets an AI agent check
Uniswap v4 hooks before swapping. `check_hook` returns `flagged` (Hook Radar proved on-chain that the
hook settled a swap for less than its own V4Quoter quote at the same state), `clean` (every guarded
swap observed paid at least the quote) or `unknown` (no evidence either way), with the latest
shortfall proof and Etherscan links; `get_proof` and `recent_proofs` expose the proofs, and `about`
explains the method and limits. Sepolia (11155111) verdicts are on-chain proofs. `check_hook` also
covers Base (8453) from a committed pool-level replay scan — information, not proof — and falls back
to it automatically when a hook is unknown on Sepolia. `safe_quote` asks the Uniswap Trading API for
its best route, then checks every v4 hook on that route before anything is signed; it also checks
each hooked step live, by comparing Uniswap's `V4Quoter` quote with a simulated ordinary swap at one
pinned block, so a hook with no record gets an answer instead of "unknown". `find_route` goes one
step earlier: given only a token pair and an amount, it finds the candidate pools in ENS and the Hook
Registry, checks every hook, and returns the safest pool. No hook address needed.

The core is testnet-only and needs no keys, and the server never writes to chain. `safe_quote` needs
`UNISWAP_API_KEY` on the server; without it the tool is disabled with a clear message and the rest of
the server keeps working. `find_route` needs no key on Sepolia; on Base it uses the same Trading API
route and so needs the key too. The same server definition is served over Streamable HTTP at `/mcp`
(stateless) and stdio.

Tools: `list_hooks`, `find_route`, `prepare_swap`, `governed_status`, `check_hook`, `safe_quote`,
`get_proof`, `recent_proofs`, `about`. Prompt:
`before_swap`. There is no `check_pool`: no tool takes a pool id. `list_hooks` shows each listed hook's
pool count; pass the hook address to `check_hook`, or the token pair to `find_route` and let ENS
supply the pools.

## Ask Hook Radar (`POST /ask`)

The same server hosts the site's chat box. A visitor sends a plain question and the server runs a
language model that may only call the read-only tools above, then answers.

```http
POST /ask
content-type: application/json

{ "message": "swap 1 hwETH for hwUSD, safest pool",
  "history": [{ "role": "user", "content": "..." }] }
```

Response: `{ "answer": string, "toolCalls": [{ "name", "args", "result" }], "refused"?: true,
"limited"?: true, "swap"?: {...} }`. An optional `wallet` field (a validated address) lets the agent
prepare a swap for the visitor's own wallet; when `prepare_swap` ran, `swap` carries its unsigned
transactions for a "Review & sign" card. The model is an OpenAI-compatible chat-completions endpoint
with tool calling
(Dolphin by default; its `reasoning` field is ignored). Env: `AGENT_API_KEY` (required, else `/ask`
returns 503 "agent offline"), `AGENT_API_BASE` (default `https://lighthouse.dphn.ai/run/text-v/v1`),
`AGENT_MODEL` (default `deepseek-ai/DeepSeek-V4.1-Flash`). Temperature is 0 and `max_tokens` 1200 per
call. The key is never logged or returned.

Server-side guards, so a chat box cannot become a bill: a global daily budget
`AGENT_DAILY_LIMIT` (default 300) and a global per-minute limit `AGENT_MINUTE_LIMIT` (default 20),
then a per-IP cap of 10 requests / 10 minutes. Over budget the answer is friendly and flagged
`limited`, with no model call. Also: message ≤ 400 chars, history ≤ 6 turns (each ≤ 600 chars, only
`user`/`assistant` roles), 4 tool rounds, 25 s total, and an off-topic keyword filter that refuses
before the model is called. Answers with no tool result behind them are capped at 300 chars. The
agent is read-only: it cannot sign, send, register or fetch the web. CORS allows only
`https://hookradar.onrender.com` and `http://localhost:*`.

```bash
curl -s https://hookradar-mcp.onrender.com/ask \
  -H 'content-type: application/json' \
  -d '{"message":"is 0x191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth safe?"}'
```

## Run it

```bash
cd mcp && bun install
bun start            # HTTP on $PORT (default 8787), health at GET /health
bun run stdio        # stdio, for local clients
bun test             # offline validation tests + live Sepolia integration tests
```

Optional: `PORT`, and `RPC_URL` (or `HOOKWATCH_RPC_URL`) to override the public Sepolia RPC.
`UNISWAP_API_KEY` turns on `safe_quote` (read only from the server environment, never logged).
`UNISWAP_TRADING_API` overrides the Trading API endpoint (default
`https://trade-api.gateway.uniswap.org/v1`).

Render (Web Service, Bun): **Build** `cd mcp && bun install` — **Start** `cd mcp && bun src/http.ts`.
Set `PORT` from Render's environment (it is injected automatically); no Dockerfile needed.

## `find_route` — pick the safest pool, no hook address needed

```
find_route({ tokenIn, tokenOut, amount, chain? })
```

`amount` is exact-input in raw token units. `chain` is `sepolia` (default, no key needed) or `base`
(Uniswap's Trading API route, needs `UNISWAP_API_KEY`). This is the tool to reach for when the user
says "swap X for Y" and has not named a hook or a pool.

`tokenIn` and `tokenOut` also accept the Sepolia demo token symbols `hwETH` and `hwUSD`
(case-insensitive). With a symbol, a small amount like `"1"` or `"0.5"` is read as **whole tokens**
(×1e18); a large integer such as `"1000000000000000000"` stays raw units, so callers that already
converted are unaffected. On `chain=base` give addresses: the demo symbols are Sepolia-only.

**Sepolia.** The candidate pools come from the `hookwatch.pools` text record on `hookwatch.eth` and
from the Hook Registry. Each pool's hook is checked twice:

1. **Record.** Its ENS name `<hook hex>.hooks.hookwatch.eth` is read; `hookwatch.status` is computed
   live by `HookStatusResolver`, so it is the router's current answer, not a copied one.
2. **Live.** `V4Quoter` is asked what the swap pays in that pool, then the same swap is simulated as
   an ordinary caller at the same pinned block. Paid more than 0.1 bps less than the quote is
   `flagged`.

Any flag wins, then any clean. Flagged pools are skipped. The rest are ranked by what the swap would
actually pay out, and the best one comes back with its label and ENS name.

**Base.** There is no ENS pool record, so the route comes from Uniswap's Trading API and every v4
hook on that route is checked the same way.

Example (Sepolia, 1 hwETH → hwUSD):

```text
Best pool: no hook, expected out 1001971020230951195.
Pool list: hookwatch.pools on hookwatch.eth + the HookRegistry (2 hook(s)).
Skipped: planted quote-dodging hook — flagged (a normal swap was paid 1799.99 bps less than the quote).
Advice: Swap through the no hook pool: nothing in Hook Radar flags it and it pays the most of the known pools.
Live check: For each hooked step, Hook Radar asked Uniswap's V4Quoter for a quote and simulated the same swap as an ordinary caller at the same block, then compared the two. It is a simulation, not the on-chain ShortfallProof.
```

The disclosed-fee hook checked clean in the same run: quoted = simulated = `994989129722295523`.

A hook that charges a **disclosed** fee is not flagged: its fee is inside the `V4Quoter` quote, so
the quote and the simulated swap agree. Only a hook that behaves differently in the swap shows a gap.

The structured result also carries `poolsSource` (`ens` or `bundled`, when the record cannot be read),
and per candidate the `recorded` verdict, the `live` verdict with `quoted`/`simulated`/`gapBps`/`block`,
and the combined `verdict`.

**Caveat.** The live check is a simulation, not the on-chain `ShortfallProof`. A hook that detects
simulation could still pass it; only the router's in-transaction comparison rules that out. If the
`hookwatch.pools` record cannot be read, the server falls back to the committed
`mcp/data/sepolia-pools.json` copy and says so in `poolsSource`.

## Demo token symbols (`hwETH`, `hwUSD`)

`find_route`, `prepare_swap` and `safe_quote` (Sepolia) accept these two symbols in place of
addresses, case-insensitively:

| Symbol | Address | Decimals |
| --- | --- | --- |
| `hwETH` | `0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB` | 18 |
| `hwUSD` | `0xBFF633e3b4e1F0C9bD76F734062AeD0fa677ce8E` | 18 |

So an MCP client can route "Swap 1 hwETH for hwUSD" without being told addresses first. `find_route`
reads a symbol amount like `"1"` or `"0.5"` as whole tokens (×1e18) and a large integer as raw units.
`prepare_swap` already takes whole tokens. `safe_quote` takes raw units and only accepts the symbols
on Sepolia (chainId 11155111); `about` lists both tokens with their addresses and decimals.

## `prepare_swap` — unsigned Sepolia demo swap

```
prepare_swap({ tokenIn, tokenOut, amount, wallet? })
```

Turns "swap 1 hwETH for hwUSD" into transactions the visitor signs, and nothing more. It never
signs or sends, needs no key, and refuses anything but Sepolia. `amount` is in whole demo tokens
(18 decimals), at most 5. Demo tokens only: hwETH `0x7F6a…51aB`, hwUSD `0xBFF6…ce8E`, given as an
address or as the symbol (case-insensitive).

The pool comes from `find_route`: the pool is refused when the best candidate is flagged or nothing
is clean. The chosen pool is quoted with Uniswap's `V4Quoter`, and the result is:

`{ chainId: 11155111, router, poolKey, zeroForOne, amountIn, quotedOut, minOut, mode: 1, wallet,
steps }`, where `minOut` is the quote minus 1%, `mode` 1 is Protect, and `steps` is an ordered list
of unsigned `{ label, to, data, value: "0" }` transactions:

1. `claim()` on the demo faucet `0x5d39…6f35` — only when `wallet` is given and its token input
   balance is below `amountIn`; it pays 5 hwETH + 5 hwUSD once per day.
2. `approve(router, amountIn)` on the input token — only when the wallet's allowance is below
   `amountIn` (without a wallet the allowance is unknown, so the approval is always included).
3. `guardedSwap(poolKey, zeroForOne, amountIn, minOut, 1, 0x)` on the router
   `0x4d8C…b732`.

Protect mode means the router itself reverts the swap if the hook pays less than Uniswap's quote, so
even a wrong pick cannot short-change the visitor. `/ask` accepts an optional `wallet` (validated
address); when `prepare_swap` ran, its response carries the same object as `swap` for the site's
"Review & sign" card. A `prepare_swap` call counts toward the four-call cap like any other tool.

## `safe_quote` — quote a route, check every hook on it

```
safe_quote({ tokenIn, tokenOut, amount, chainId?, swapper? })
```

`amount` is exact-input in raw token units. `chainId` is 11155111 (Sepolia, default) or 8453 (Base).
The tool POSTs `{tradingApi}/quote` with Uniswap's own route request, then runs Hook Radar's verdict
on every v4 hook in the response. It returns the route summary, `amountOut`, one verdict per hook,
`overall` (`flagged` | `unverified` | `clean`) and a plain advice line:

- `Do not take this route: hook 0x… is flagged.`
- `No hook in this route has a shortfall on record.`

### Live check

Every hooked step is also checked live, at one pinned block:

1. Ask Uniswap's `V4Quoter` what that step pays (the quote).
2. Swap the same amount through the same pool as an ordinary caller. A tiny probe contract is
   injected at a throwaway address with an `eth_call` state override, and the swap reverts with its
   result, so nothing settles and no funds or keys are needed.
3. Compare the two. Paid less than the quote by more than 0.1 bps is `flagged`; equal is `clean`;
   could not run is `unknown`, with the reason.

Each hook's final verdict combines the recorded verdict with the live one: any flag wins, then any
clean. So a hook with no record is now checked live instead of staying `unknown`.

The live check is a simulation, not the on-chain `ShortfallProof`. A hook that detects simulation
itself (gas, coinbase, and so on) could still pass it; only the on-chain router rules that out.
When the check cannot run, the route stays `unverified` and the answer says why.

Sepolia hooks are also checked on-chain (same record as `check_hook`); Base hooks use the committed
pool-level scan below. Without `UNISWAP_API_KEY`, the tool returns
`safe_quote is disabled on this server (no Uniswap API key)` and the server still starts. The key is
never logged or included in any output.

## `governed_status` — the live governed demo account

```
governed_status()
```

Reads the Bloxchain governed account on Ethereum Sepolia (`0xA726…663A`) and its policy
(`0x222B…DbCD`), read-only and with no arguments. It uses plain ABIs — `routineCap()`, the
`GovernedSwap` event, `getPendingTransactions()` / `getTransaction(id)` sent from the owner, and
ERC-20 `balanceOf` — with no `@bloxchain` dependency. Role-gated views are sent from the owner
because a call from `0x0` reverts `NoPermission(0x0)`.

It returns:

- the rules in plain words: a routine swap up to the live `routineCap()` (1 hwETH) through a hook
  Hook Radar recorded clean runs at once; bigger or unrecorded swaps are held for the owner; flagged
  hooks and token transfers out are rejected on chain;
- the account, policy, owner, agent and broadcaster addresses with Etherscan links;
- the account's live `hwETH` and `hwUSD` balances;
- every pending time-locked request with its status and release time (ISO), plus the recorded demo
  request's purpose;
- the last allowed (`routineSwap`), held (`heldSwap`) and rejected demo transactions, each with a
  `https://sepolia.etherscan.io/tx/…` link, plus any recent `GovernedSwap` events in a bounded log
  window.

The recorded demo transactions come from the committed `mcp/data/governed.sepolia.json` copy of
`governed/deployment.sepolia.json`, trimmed to addresses, transaction hashes, ids and labels. Live
reads share one 10 s budget (`MCP_GOVERNED_STATUS_MS` overrides it); each read fails on its own, so a
slow or broken RPC still returns the rules and recorded links, with every failure named in `errors`
and summarised in the text.

```text
Governed account 0xA726…663A on Sepolia (…).
Policy 0x222B…DbCD (…).
Rules:
- Routine: up to 1 hwETH through a hook Hook Radar has recorded clean → runs at once.
- Bigger or unrecorded → held for the owner.
- Flagged hooks, token transfers out → rejected on chain.
Owner: …  Agent: …  Broadcaster: …
Balances: 10 hwETH, 3 hwUSD.
Pending 1 time-locked request(s):
- #10 swapReviewed 3 hwETH -> hwUSD, releases 2026-12-07T13:07:27.777Z (still held).
Last allowed: 0xd189…4894 (https://sepolia.etherscan.io/tx/0xd189…4894)
Last held: 0x1121…f603 (https://sepolia.etherscan.io/tx/0x1121…f603)
Last rejected: 0x841f…ff2e (https://sepolia.etherscan.io/tx/0x841f…ff2e)
```

## Base coverage (chainId 8453)

`forensics/out/base-scan-wide.json` is gitignored, so the server loads a committed, trimmed copy at
`mcp/data/base-scan.json`: per hook only `{hook, poolStatus, status, swapsChecked}`, plus the scan
metadata (blocks 66,330,001..66,405,000 and `generatedAt`). `check_hook` accepts `chain`
`auto` (default: Sepolia first, Base when unknown there), `sepolia`, or `base`, and answers with
chain `"Base (replay, not on-chain proof)"`: the pool-level verdict plus the caveat from
[docs/base-scan.md](base-scan.md) — replaying a real trade against `V4Quoter` at block-1 is
information, not the on-chain `ShortfallProof`. Pool-level `shortfall` maps to `flagged`.

## Claude.ai / Claude Desktop (custom connector)

Settings → Connectors → Add custom connector, name `Hook Radar`, URL:

```
https://hookradar-mcp.onrender.com/mcp
```

Claude Desktop: Settings → Connectors → Add custom connector with the same URL (no auth header).

## Claude Code

```bash
claude mcp add --transport http hookradar https://hookradar-mcp.onrender.com/mcp
```

## Cursor

`~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project):

```json
{
  "mcpServers": {
    "hookradar": { "url": "https://hookradar-mcp.onrender.com/mcp" }
  }
}
```

## ChatGPT

Settings → Connectors → Advanced / Developer mode → Create, name `Hook Radar`, MCP server URL
`https://hookradar-mcp.onrender.com/mcp`, authentication `No authentication`.

## Local stdio (Claude Desktop, Cursor, any MCP client)

```json
{
  "mcpServers": {
    "hookradar": {
      "command": "bun",
      "args": ["/absolute/path/to/hookwatch/mcp/src/stdio.ts"]
    }
  }
}
```

## Try it

> Check `191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth` before I swap. Is it safe?

Expected: `FLAGGED`, latest proof #4 paid 82.00% of its own quote (17.99% short), and the advice
"Do not swap through this hook."

> Swap 1 hwETH for hwUSD. Find me the safest pool.

Expected: Claude calls `find_route` with the two pool tokens and amount `1000000000000000000` on
Sepolia. The answer says `Best pool: no hook, expected out 1001971020230951195`, names
`hookwatch.pools on hookwatch.eth + the HookRegistry` as the pool list, and lists the planted
quote-dodging hook as skipped — flagged, a normal swap was paid 1799.99 bps less than the quote.
