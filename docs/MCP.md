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
pinned block, so a hook with no record gets an answer instead of "unknown".

The core is testnet-only and needs no keys, and the server never writes to chain. `safe_quote` needs
`UNISWAP_API_KEY` on the server; without it the tool is disabled with a clear message and the rest of
the server keeps working. The same server definition is served over Streamable HTTP at `/mcp`
(stateless) and stdio.

Tools: `check_hook`, `safe_quote`, `get_proof`, `recent_proofs`, `about`. Prompt: `before_swap`. There
is no `check_pool`: Hook Radar has no on-chain poolId→hook registry, so pass the hook address.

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
