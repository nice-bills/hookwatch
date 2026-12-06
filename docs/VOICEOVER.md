# Voiceover (read this, about 3:40)

Read calmly. Leave a 1-second pause at each blank line. One file per section: 1.wav, 2.wav, 3.wav, 4.wav, 4b.wav, 5.wav, 6.wav.

## 1. STOP + STAY (0:00–0:12): the question

I asked my AI agent to make a swap. One of the pools it could pick quietly pays eighteen percent less than it quotes. Which one, and how would my agent even know?

## 2. FEEL (0:12–0:35): it's about you

A Uniswap v4 hook can show your agent one price and pay it another. The quote looks fine. The swap event looks fine. But you get less, and nobody tells you.

Therefore your agent needs to know who to trust before it signs. It can't go reading websites. It needs a name it can just ask.

## 3. THE TURN (0:35–1:10): one line, then the agent asks ENS

So I gave Claude one line: Hook Radar.

It reads the list of pools from an ENS record on hookwatch.eth, plus the Hook Registry. Then it reads each hook's own ENS name, which holds that hook's status.

One hook comes back flagged, eighteen percent under its own quote. So Claude skips it and picks the safe pool that pays the most.

## 4. NO CLAUDE? (1:10–1:50): the site's agent, and your own wallet

But not everyone runs Claude. So the site has its own agent. Connect a wallet and just ask.

The agent never holds your keys. It prepares the swap, and you approve every step yourself. The swap runs in protect mode: if the hook pays less than Uniswap's quote, the router cancels it.

And it only talks about hooks and swaps, with a hard daily budget.

## 4b. GOVERNED (1:50–2:25): the agent's own wallet has rules, on chain

But an agent that trades on its own shouldn't hold a key with unlimited power. So our trading agent's funds live in a Bloxchain account, with three keys: the agent can only ask, a relayer only submits, and I approve.

Small swaps through hooks Hook Radar has recorded clean go through at once. Anything bigger waits on chain until I approve it.

And if the agent tries to send tokens out, or swap through the flagged hook, the chain itself says no.

## 5. FINISH (2:25–3:15): pay off the 18%

But why trust that status? Because nobody types it in. A resolver with no owner and no storage computes it from on-chain proofs every time it's read.

Our router asks Uniswap's own quoter for a price, makes the swap, and compares the two in the same transaction. When a hook pays less, the proof lands on chain. That's the eighteen percent, on chain, for good.

And it's not just our two hooks. Any hook developer can list theirs in the Hook Registry, inspired by ERC-8004. Listing doesn't earn trust; only the proof record does.

On Base mainnet it answers from a replay of real swaps. That's information, not proof, and it says so.

## 6. SEND (3:15–3:40): the one-sentence retell

Claude, the site, or your own agent framework: it's the same one question before every swap.

Hook Radar gives every Uniswap hook an ENS name your AI agent can ask before it swaps.

One line to connect. Live on Sepolia testnet.
