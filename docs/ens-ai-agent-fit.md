# Is Hook Radar an "AI agent" project? (ENS prize fit)

## Short answer
Hook Radar is not an AI agent. It is a safety service that agents use, and the ENS prize rewards names that help agents find, check and trust each other. That fits.
The weak spot: our two agents (the canary and the trader) follow fixed rules. They use no AI language model, so a judge who wants to see a real AI agent might mark us down.

## What we already have that the ENS prize asks for
- Two agents have ENS names: canary and trader, directly under hookwatch.eth. Each publishes:
  - a plain description that another agent can read (ENSIP-26, the agent-context record);
  - a link to its entry in the official on-chain agent registry (ERC-8004).
- Every hook has its own name (`<hook>.hooks.hookwatch.eth`). That name's status answer is computed live from on-chain proofs, so no one can edit the resolver's answer. The name owner (us, on testnet) could repoint the resolver.
- The trader agent reads that status before every swap and walks away from flagged hooks. The ENS name changes what the agent does; it is not a label.

## Second-order thinking (what happens next if we change nothing)
1. A judge reads "AI agents" and sees agents with no AI in them, so they may think "bots, not agents".
2. But most entries will be an AI chat app with a name added on. Ours uses ENS for real work (a status computed live, read before each trade). Judges who read past the surface score that higher.
3. Bolting an AI model onto the trade decision would make things worse. A model that can be talked into swapping through a flagged hook makes the safety story weaker.
4. The best move: keep the safety rule fixed, and make an AI agent the user of it.

## Cheap fix (about 2–3 hours, no new contracts)
- Build a small server that AI apps can plug into (an MCP server) with one tool: `check_hook(name or address)`. It reads the ENS status and the latest proof.
- Publish that server's address in the `agent-endpoint` record (ENSIP-26). An AI agent can then find our tool through ENS alone.
- In the demo video, Claude is asked "swap 0.001 ETH through this pool". It calls the tool, sees "flagged" and refuses on camera.
- That changes the line we can say from "rule-based bots" to "any AI agent can find Hook Radar by its ENS name and use it".

## Risks
- Hosting the server is one more free Render service. It must stay read-only and hold no keys.
- If the time runs short, skip it and say honestly in the README: "Hook Radar is infrastructure for agents; the demo agents are rule-based on purpose."
