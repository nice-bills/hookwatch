# Demo video pipeline

Builds `hookradar-demo.mp4` (1920x1080, 30 fps, H.264 + AAC, about 3:00) for
[`docs/VIDEO-SCRIPT.md`](../docs/VIDEO-SCRIPT.md). Every shot is a live page or a replay
of output that was really captured. Nothing is typed in by hand.

Needs: node, ffmpeg/ffprobe, Playwright with Chromium (found automatically at the mise
install; otherwise set `PLAYWRIGHT_NODE_MODULES`). One browser runs at a time.

## Run order

```bash
cd video

# 1. Capture real output (once; re-run after MCP server changes).
#    Runs `claude -p "<prompt>"` with only the hookradar MCP server (uses your Claude plan,
#    about $0.12), plus one direct MCP call of check_hook on the Base hook.
./capture/capture.sh                 # → captured/find_route.jsonl, captured/check_hook.json
#    or, to refresh only the check_hook result: ./capture/capture.sh --check-hook-only

# 2. Record the shots (about 4 minutes). Preview with the mock signer:
node shots/run-all.mjs
#    Real wallet scene with your own signer module (see "Signer" below):
HOOKRADAR_SIGNER=/path/to/my-signer.mjs node shots/run-all.mjs site-ask
#    Any single shot:   node shots/run-all.mjs etherscan explorer

# 3. Drop the voiceover in this folder: 1.wav … 6.wav (or .mp3 / .m4a), one per section.

# 4. Build. Without voice files it uses the script timings and a silent track.
./build.sh                           # → hookradar-demo.mp4, stills/1.png … 6.png
```

Check `stills/` (one frame per section) before you watch the whole cut.

## How timing works (sound first)

- Each section lasts as long as its `N.wav` (plus `tailPad`, 0.35 s). With no file it uses
  `seconds` from `config.mjs` (12/23/35/40/50/25, total 3:05).
- Each shot writes `out/clips/<shot>.cues.json` (page ready, typed, answered, signed…). The edit
  keeps only the cue ranges listed in `config.mjs`, so page loads and network waits are cut.
- Clips split a section by `weight`. After you listen to the voiceover, set
  `beats: [s1, s2, …]` on a section to start each clip on a spoken beat.
- A clip that is too short holds its last frame. One that is up to 1.2x too long is sped up.
  Anything longer is trimmed at the end, and the build prints a warning.

## Files

| Path | What |
|---|---|
| `config.mjs` | **All** URLs, selectors (ordered candidate lists), prompts, proof #4 values, section plan, captions |
| `shots/*.mjs` | One Playwright script per shot; `shots/run-all.mjs` records them in order |
| `lib/rec.mjs` | Recording, cue marks, human typing, eased wheel scroll and zoom, overlay (cursor, rings, labels, captions) |
| `lib/wallet.mjs` | Injected EIP-1193 `window.ethereum` that forwards to your signer module |
| `lib/replay.mjs` | Turns the captured files into terminal replay steps, with a local-path privacy guard |
| `lib/build.mjs`, `build.sh` | Edit, fit, captions, audio mix, final mp4, stills |
| `pages/*.html` | Terminal replay, proof #4 split card, integrations list, end card |
| `capture/` | The real capture script and its MCP config |
| `mock-signer.mjs` | Test-only signer: fake address, fake hashes, sends nothing |
| `lessons.md` | Revision notes; read before the next pass |

## Signer (wallet scene)

The site sees an injected `window.ethereum`. Accounts, chain and send requests go to Node,
and Node calls the module named by `HOOKRADAR_SIGNER`:

```js
export const address = "0x…";                              // your Sepolia test wallet
export async function sendTransaction(tx) { /* sign + send */ return hash; } // tx = { from, to, data, value }
export async function getTransactionReceipt(hash) { … }    // optional; else read from public Sepolia RPC
```

- The pipeline never creates, asks for or stores a key.
- The provider refuses any transaction that sends ETH or goes to a contract other than the
  faucet, the router, hwETH or hwUSD.
- Every signature shows the caption "Test wallet signs".
- With the mock signer, a "MOCK SIGNER · preview · nothing is sent" tag is burned in.

Each take calls the site's live agent twice, and the agent has a daily budget, so don't loop it.
If the agent is offline the page would play a recorded run, so the shot stops instead of
recording that.

## Honesty rules the shots follow

- Overlays (cursor, rings, labels, captions) are added on top. Page values are never edited.
- Etherscan does not decode the router's logs. The shot uses Etherscan's own per-word
  converter (Hex → Number) and labels the fields from `IHookWatch.sol`:
  - log 191 is `ShortfallRecorded` (gapBps 1799).
  - log 192 is `GuardedSwap` (quoted 996991053979452, settled 817532664263151).
  - The script's name "ShortfallProof event" is not the on-chain event name.
- `claude mcp add …` is shown as text only. Running it would change your Claude config.
- `capture/sanitize.mjs` keeps only the assistant/user turns (drops init, hook and cost events and session ids).
- Terminal shots replay `captured/` exactly. Long tool results are clipped with a visible
  "… +N lines". The run's init and cost events are never shown.
