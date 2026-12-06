# Integrations

Drop-in "check the hook before you swap" tools for agent frameworks. Each one wraps
`@hookwatch/sdk` (no chain reads are re-implemented), is read-only, and is pinned to
versions that exist on npm. Full source is in [`integrations/`](../integrations);
each folder has its own `bun test` that runs against live Sepolia and skips when
offline.

Verdicts are `clean`, `flagged` or `unknown`. `unknown` is not clean, and `clean` is
observed history, not a guarantee: keep a `minOut` guard. Sepolia (11155111) only.

## MCP server (no code)

Point any MCP client at `https://hookradar-mcp.onrender.com/mcp`. Tools:
`list_hooks`, `find_route`, `check_hook`, `safe_quote`, `get_proof`, `recent_proofs`, `about`; prompt: `before_swap`.
`find_route` is the one to start with when the user has named only a token pair: it reads the pools
from `hookwatch.pools` on `hookwatch.eth` and the Hook Registry, reads each hook's status from ENS,
and returns the safest pool. `safe_quote` needs `UNISWAP_API_KEY` on the server on every chain,
including Sepolia; `find_route` needs it only on Base. `check_hook` and `list_hooks` need no key.

## Vercel AI SDK (`ai` 7.1.1)

[`integrations/vercel-ai`](../integrations/vercel-ai)

```ts
import { generateText, stepCountIs } from "ai";
import { hookRadarTools } from "./integrations/vercel-ai/src/tools.js";

const { text } = await generateText({
  model, tools: hookRadarTools(), stopWhen: stepCountIs(4),
  prompt: "Check 0x1913…4044 before I swap through it.",
});
```

`hookRadarTools()` returns `checkHook` and `recentProofs`. The 30-line
[`example.ts`](../integrations/vercel-ai/example.ts) reads `OPENAI_API_KEY`,
`OPENAI_BASE_URL` and `OPENAI_MODEL` from the environment.

## Coinbase AgentKit (`@coinbase/agentkit` 0.10.4)

[`integrations/agentkit`](../integrations/agentkit)

```ts
import { AgentKit } from "@coinbase/agentkit";
import { hookRadarActionProvider } from "./integrations/agentkit/src/provider.js";

const agentkit = await AgentKit.from({
  walletProvider, actionProviders: [hookRadarActionProvider()],
});
// read-only actions: check_uniswap_v4_hook, guard_swap_route
```

`guard_swap_route` takes every hook address on the route and returns `ok`/`refuse`;
it refuses if any hook is `flagged` or `unknown`. Sepolia only, no wallet use.

## LangChain JS (`@langchain/core` 1.5.2)

[`integrations/langchain`](../integrations/langchain)

```ts
import { checkHookTool } from "./integrations/langchain/src/tools.js";

const verdict = await checkHookTool.invoke({
  hook: "0x191339C561F3cd9e05e71C235859467F3d544044",
}); // { status: "flagged", ... }
```

`hookRadarTool({ rpcUrl, hookWatch })` builds the same tool with explicit endpoints.

## elizaOS (`@elizaos/core` 2.0.5)

[`integrations/eliza`](../integrations/eliza)

```ts
import { hookRadarPlugin } from "./integrations/eliza/src/plugin.js";

const plugin = hookRadarPlugin(); // action: CHECK_UNISWAP_V4_HOOK
```

Parameters come through `options.parameters.hook`; the handler returns an
`ActionResult` whose text states the verdict and whether to refuse.

## Environment

All four read the SDK defaults: `HOOKWATCH_RPC_URL` (or `RPC_URL`) and
`HOOKWATCH_ADDRESS`; per-call options override them. No keys are needed, because
every integration is read-only.
