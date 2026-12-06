# Demo video script (about 2:30)

Built on Tuan Le's 5 steps (Stop, Stay, Feel, Finish, Send):
- **Format steal:** "Hey Claude, do this for me". Everyone has seen that video. The twist is that the agent nearly gets robbed and catches it.
- **No product in the hook.** Open a question in the first 2 seconds, and answer it only at the end.
- **"But" and "therefore" between beats, never "and then".** Every shot shows something new; cut anything that doesn't.

Record at 1080p or 1440p, 30 fps. Lime `#a3ff4f` captions on black. No music under the voiceover. Total speaking is about 330 words, which is fine at a calm pace.

---

## 1. STOP + STAY (0:00–0:10): the question

| Picture | Voiceover |
|---|---|
| Claude chat, close up. The prompt types itself: **"Swap 1 hwETH for hwUSD. Find me the safest pool."** Freeze the frame just before Claude answers. Caption: **"One of these pools pays 18% less than it promises."** | "I asked my AI agent to make a swap. One of the pools it could pick quietly pays eighteen percent less than it quotes. Which one, and how would my agent even know?" |

Why it works: everyone knows this setup (you ask an agent to do a job), so viewers stop. The open question ("which one?") makes them stay. "Swap", "pool" and "18%" give them their bearings without naming the product.

## 2. FEEL (0:10–0:30): it's about you

| Picture | Voiceover |
|---|---|
| Split screen, from proof #4. Left: quoted `0.000996991 hwUSD`. Right: what the pool settled, `0.000817533 hwUSD`, on about 0.001 hwETH in. Caption: **quoted vs settled, on chain**. The gap pulses red. | "A Uniswap v4 hook can show your agent one price and pay it another. The quote looks fine. The swap event looks fine. **But** you get less, and nobody tells you." |
| Cut back to the chat. | "**Therefore** your agent needs to know who to trust before it signs. It can't go looking at websites. It needs a name it can just ask." |

## 3. THE TURN (0:30–1:05): the agent asks ENS

| Picture | Voiceover |
|---|---|
| Claude calls `find_route`. Zoom on the tool call, then the 3 pools landing one by one, each with its ENS name. | "So Claude asks Hook Radar. It reads the list of pools from an ENS record on `hookwatch.eth`, plus the Hook Registry. **Then** it reads each hook's own ENS name, which holds the hook's status." |
| The planted hook row: struck through, **FLAGGED, 18% under quote**. Claude picks the plain pool. | "One hook comes back flagged, eighteen percent under its own quote. **So** Claude skips it and picks the safe pool that pays the most." |
| The answer card, still. Caption: **No hook address. ENS names, plus the Hook Registry.** | |

## 4. FINISH (1:05–1:55): pay off the 18%

The 18% from the first shot must pay off here (Chekhov's gun).

| Picture | Voiceover |
|---|---|
| Site lookup. Type `191339c5….hooks.hookwatch.eth`. The result reads **FLAGGED** with the raw ENS record underneath. | "**But** why trust that status? Because nobody writes it by hand. A resolver with no owner computes it from on-chain proofs, every time it's read. Nobody can edit the answer; the name owner — us, on testnet — could repoint the resolver." |
| Etherscan: proof #4, the `ShortfallProof` event, with `quoted 0.000996991` and `settled 0.000817533` and `gapBps 1799` highlighted. | "Our router asks Uniswap's own quoter for a price, makes the swap, and compares the two in the same transaction. When a hook pays less, the proof lands on chain. That's the eighteen percent, on chain, forever." |
| Hook Explorer page: the registry list, then the Base hooks with their "can change swap amounts" chips. | "**And it's not just our two hooks.** Any hook dev can list theirs in the Hook Registry. It's inspired by ERC-8004: an ENS name for identity, proofs for reputation, and the check inside the swap. Listing doesn't earn trust; only the proof record does." |
| Quick cut: Claude calls `check_hook` on Base hook `0x0469a4bd…40c0`, from the committed replay scan. Result: **CLEAN (Base (replay, not on-chain proof))**, pool-level clean over 5 replayed swaps. | "On Base mainnet, there is no ENS record yet, so it answers from a replay of real swaps. Clean means the pool paid at least its quote in that window. Information, not proof." |

Edit rule: if a frame doesn't add new information, cut it. Keep each Etherscan shot under 3 seconds and zoom on the numbers.

## 5. SEND (1:55–2:20): the one-sentence retell

| Picture | Voiceover |
|---|---|
| Black screen. The lime HOOK RADAR wordmark sweeps in, the footer shot from the site. | "Hook Radar gives every Uniswap hook an ENS name your AI agent can ask before it swaps." |
| One terminal line: `claude mcp add --transport http hookradar https://hookradar-mcp.onrender.com/mcp`. Then the site URL and `hookwatch.eth`. | "One line to connect your agent. Live on Sepolia." |

The retell a viewer passes on: *"It's an ENS name that tells your AI which Uniswap hooks rip you off."* The emotion is surprise (the 18%) plus relief (the agent caught it).

---

## Shot list (record in this order)
1. Claude chat with the Hook Radar MCP connected: the `find_route` prompt and its answer. A real call; the numbers match the site.
2. The site's #ai chat demo, as backup B-roll.
3. Site lookup for `191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth`.
4. Etherscan for proof #4 (`0xd1343fd1…`), event logs tab.
5. The Hook Explorer page (registry plus Base).
6. A Claude chat or terminal running `check_hook` on a Base hook from the replay scan (`0x0469a4bd3724dc86c9542f4694c976da13c450c0`).
7. The site footer wordmark sweep.

## Checks before publishing
- Every number on screen is a real output: 18%, and proof #4's quoted `0.000996991` vs settled `0.000817533` hwUSD. If you add the live check shot, label it a simulation (its 1799.99 bps gap is simulated, not on chain).
- Say "Sepolia testnet" once. Say "the live check is a simulation" when it appears, and "Base is a replay, not proof" over the Base shot.
- Don't call hooks "agents".
