# Lessons (read before each pass)

Newest first. Add a line whenever a take or a cut goes wrong.

## 2026-12-06 — first build

- **The real Claude run never reached `find_route`.** It failed twice the same way.
  - With the scripted prompt, Claude cannot get the hwETH/hwUSD addresses: `about` and
    `list_hooks` don't list them, and `find_route` needs 0x addresses.
  - Claude stops and asks for the addresses. That answer is honest, but section 3's voiceover
    says it "picks the safe pool".
  - Fix it in the MCP server, not in the video. For example, put the demo tokens in `about`,
    or let `find_route` accept the symbols. Then re-run `capture/capture.sh` and
    `node shots/run-all.mjs term-turn`.
- **The first capture leaked a local path.** Claude tried `grep` in the user's home folder.
  - The capture now blocks built-in tools (`--disallowedTools`).
  - `lib/replay.mjs` refuses to replay any home or `/tmp` path.
- **The site's hero is sticky.** When the page scrolls, the next section slides over it.
  - The wallet shot never scrolls the page. It scrolls only the chat's own list and zooms with a
    body transform.
  - When the composer must be clicked, zoom out first.
- **`find()` takes the first visible candidate.** A container that exists before the result
  (`[data-result]`) wins over the real target. Don't list a container that is always present
  as a fallback.
- **Zoom transforms `<body>`; the overlay lives on `<html>`.** That keeps rings unscaled. Draw
  a ring after its zoom has finished.
- **Rings use the text's own extent** (a Range), not the block width, so a full-width heading
  doesn't get a ring across the whole screen.
- **Etherscan has no "Dec" for undecoded logs.** Each data word has its own "Hex ▾" menu, and
  the shot clicks `a[href*="funcOnclick('Num', 'N_k')"]`.
- **Typing speed.** At normal speed a 60-character ENS name took 8 s. Long identifiers use
  `{ min: 22, spread: 26 }`.
- **A/V drift.** About 0.06 s per section comes from AAC framing, so 0.4 s over 6 sections.
  That is fine. If lips ever matter, cut sections on whole frames.
- **Playwright records at 25 fps.** The build re-times to 30 fps, so expect slight judder in
  fast pans. Keep pans slow and eased.
- **Section 6 weights.** footer-sweep needs about 9.8 s of cut; at weight 7 it was trimmed. It is now
  8.4 and end-card is 11.4, with both under the 1.2x speed cap. With real voice, set `beats` instead.
- **The site moved lookup into the Explorer** (`explorer.html`, search box `[data-q]`, Enter runs the check;
  `lookup.html` now only redirects). Config lists explorer.html first; the shot presses Enter when no button exists.
- **Footer approach:** jump 1.3 viewports above the wordmark. At 2.4 the wheel scroll ran through a new
  section and took 15 s. The sweep still plays on camera.
- **Raw captures:** `capture/sanitize.mjs` drops init, hook and cost events and session ids. The init event
  held the temp cwd and the local plugin and skill lists.
- **Wallet guard tested** (mock signer): it refuses off-allowlist, missing `to`, ETH value, wrong `from`,
  personal_sign and signTypedData, and accepts a mixed-case router address.
- **Clean run:** `node shots/run-all.mjs` takes about 4.5 minutes and `./build.sh` about 1.5 minutes.
