# Hook Radar MCP server

Hook Radar is a read-only [MCP](https://modelcontextprotocol.io) server that lets an AI agent check
Uniswap v4 hooks before swapping. `check_hook` returns `flagged` (Hook Radar proved on-chain that the
hook settled a swap for less than its own V4Quoter quote at the same state), `clean` (every guarded
swap observed paid at least the quote) or `unknown` (no evidence either way), with the latest
shortfall proof and Etherscan links; `get_proof` and `recent_proofs` expose the proofs, and `about`
explains the method and limits. It is testnet-only (Ethereum Sepolia), needs no keys, and never writes
to chain. The same server definition is served over Streamable HTTP at `/mcp` (stateless) and stdio.

Tools: `check_hook`, `get_proof`, `recent_proofs`, `about`. Prompt: `before_swap`. There is no
`check_pool`: Hook Radar has no on-chain poolId→hook registry, so pass the hook address.

## Run it

```bash
cd mcp && bun install
bun start            # HTTP on $PORT (default 8787), health at GET /health
bun run stdio        # stdio, for local clients
bun test             # offline validation tests + live Sepolia integration tests
```

Optional: `PORT`, and `RPC_URL` (or `HOOKWATCH_RPC_URL`) to override the public Sepolia RPC.

Render (Web Service, Bun): **Build** `cd mcp && bun install` — **Start** `cd mcp && bun src/http.ts`.
Set `PORT` from Render's environment (it is injected automatically); no Dockerfile needed.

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
