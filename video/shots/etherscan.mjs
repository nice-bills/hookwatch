// Section 5: proof #4 on Sepolia Etherscan, event logs. The router's logs are not decoded there, so
// the shot uses Etherscan's own per-word converter (Hex ▾ → Number) and adds field-name labels (from IHookWatch.sol)
// next to the values. Page values are never edited; the shot checks they match config.proof4.
import { recordShot, runStandalone, sleep, cfg } from "../lib/rec.mjs";

const P = cfg.proof4;

/** Smallest element on the logs tab that holds a given topic-0 prefix and its Data section. */
async function logBlock(page, topicPrefix) {
  const handle = await page.evaluateHandle((tp) => {
    const root = document.querySelector("#eventlog-tab-content") ?? document.body;
    const hit = [...root.querySelectorAll("div")].filter((d) => d.innerText.includes(tp) && /Data/.test(d.innerText));
    hit.sort((a, b) => a.innerText.length - b.innerText.length);
    return hit[0] ?? null;
  }, topicPrefix);
  return handle.asElement();
}

/** Element whose own text holds value v, inside root. */
async function valueEl(root, v) {
  const hnd = await root.evaluateHandle((r, v) => {
    const w = document.createTreeWalker(r, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) if (n.nodeValue.includes(v)) return n.parentElement;
    return null;
  }, v);
  return hnd.asElement();
}

const shot = () =>
  recordShot("etherscan", async ({ page, cue, h }) => {
    await page.goto(cfg.urls.etherscanTx(P.tx), { waitUntil: "domcontentloaded", timeout: 60000 });
    await sleep(2500);
    const ok = await h.find(cfg.sel.etherscan.cookieOk, { timeout: 3000 }).catch(() => null);
    if (ok) await ok.click().catch(() => {});
    await page.locator("#eventlog-tab-content, [id^=event_dec_data_]").first().waitFor({ state: "attached", timeout: 20000 });
    await sleep(800);

    // ShortfallRecorded (topic0 0x412a294f…) and GuardedSwap (topic0 0x1ef7e4e0…).
    const shortfall = await logBlock(page, "0x412a294f");
    const guarded = await logBlock(page, "0x1ef7e4e0");
    if (!shortfall || !guarded) throw new Error("could not find the router's two log entries on Etherscan");

    // Undecoded data words: use Etherscan's own per-word converter (Hex ▾ → Number). Done before the
    // "ready" cue, so it is cut from the edit.
    for (const blk of [shortfall, guarded]) {
      for (const b of await blk.$$("[id^=convert_button_]")) {
        const id = (await b.getAttribute("id")).replace("convert_button_", "");
        await b.scrollIntoViewIfNeeded();
        await b.click();
        await page.locator(`a[href*="funcOnclick('Num', '${id}')"]`).click({ timeout: 5000 });
        await sleep(250);
      }
    }
    await sleep(800);
    const text = (await shortfall.innerText()) + "\n" + (await guarded.innerText());
    const missing = [P.gapBps, P.quotedWei, P.settledWei].filter((v) => !text.includes(v));
    if (missing.length) throw new Error(`Etherscan did not show ${missing.join(", ")} after Hex→Number; check the converter selectors`);

    const q = await valueEl(guarded, P.quotedWei);
    const s = await valueEl(guarded, P.settledWei);
    const g = await valueEl(shortfall, P.gapBps);
    const lab = async (el, text) => {
      const r = await el.evaluate((e) => {
        const rg = document.createRange();
        rg.selectNodeContents(e);
        const x = rg.getBoundingClientRect();
        return { right: x.right, y: x.top + x.height / 2 };
      });
      await h.label(text, Math.min(r.right + 30, 1920 - 760), r.y - 22);
    };

    await h.scrollTo(q, { at: 0.42 });
    cue("ready");
    await sleep(400);
    await h.zoomOn(q, 2.0, 1000);
    await h.ring(q, 8);
    await lab(q, `GuardedSwap · quoted = ${P.quoted} hwUSD`);
    cue("quoted");
    await sleep(2200);
    await h.ring(s, 8);
    await lab(s, `GuardedSwap · settled = ${P.settled} hwUSD`);
    cue("settled");
    await sleep(2400);
    await h.clearRings();
    await h.zoomOut(700);
    await h.scrollTo(g, { at: 0.45, settle: 200 });
    await h.zoomOn(g, 2.0, 900);
    await h.ring(g, 8);
    await lab(g, `ShortfallRecorded · gapBps = ${P.gapBps} (17.99%)`);
    cue("gap");
    await sleep(2600);
  });

export default shot;
await runStandalone(import.meta, shot);
