// Section 4: the site's own agent. Connect the injected test wallet, ask for the swap, sign each
// step (claim → approve → swap) through $HOOKRADAR_SIGNER, then the poem refusal.
// The live agent is called twice per take (it has a daily budget), so don't loop this.
import { recordShot, runStandalone, sleep, cfg } from "../lib/rec.mjs";
import { installWallet, loadSigner } from "../lib/wallet.mjs";

const A = cfg.sel.ask;

/** Bring an element into view by scrolling only the chat's own message list (eased, like the
 *  site's scrollDown), never the page: the hero is sticky and the next section slides over it. */
async function reveal(page, loc, at = 0.15) {
  await loc.evaluate(async (el, at) => {
    const box = el.closest(".chat-body") ?? el.parentElement;
    const r = el.getBoundingClientRect(), b = box.getBoundingClientRect();
    const target = Math.max(0, Math.min(box.scrollHeight - box.clientHeight, box.scrollTop + r.top - b.top - b.height * at));
    const from = box.scrollTop, t0 = performance.now(), ms = 700;
    const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
    await new Promise((res) => { const f = (n) => { const t = Math.min(1, (n - t0) / ms); box.scrollTop = from + (target - from) * ease(t); t < 1 ? requestAnimationFrame(f) : res(); }; requestAnimationFrame(f); });
  }, at);
  await page.evaluate(() => window.scrollY && window.scrollTo(0, 0));
  await sleep(150);
}

const shot = async () => {
  const signer = await loadSigner();
  let pageRef = null;
  return recordShot(
    "site-ask",
    async ({ page, cue, h }) => {
      pageRef = page;
      await page.goto(cfg.urls.site, { waitUntil: "domcontentloaded", timeout: 60000 });
      await h.ready(800);
      if (signer.mock) await page.evaluate(() => window.__vid.tag("MOCK SIGNER · preview · nothing is sent"));
      const box = await h.scrollTo(A.section, { at: 0.3, ifNeeded: true });
      // Eased zoom on the chat so its text reads at 1080p (keeps the page's own layout).
      await h.zoomOn(box, 1.45, 10);
      cue("ready");
      await sleep(600);

      // Connect: the button flips to the short address when the wallet answers.
      const btn = await h.click(A.wallet);
      await page.waitForFunction((el) => !/connect/i.test(el.textContent), await btn.elementHandle(), { timeout: 15000 });
      cue("connected");
      await sleep(900);

      await h.type(A.input, cfg.prompts.siteSwap);
      await sleep(400);
      await page.keyboard.press("Enter");
      cue("sent");

      // Wait for the agent: tool chip first, then the Review & sign card.
      const chip = await Promise.race([
        h.find(A.toolChip, { timeout: 90000 }),
        h.find(A.offline, { timeout: 90000 }).then(() => { throw new Error("agent offline or limited: the page would show a recorded run, not a live one. Not recording that."); }),
      ]);
      cue("answered");
      await h.ring(chip, 8);
      await sleep(1400);
      await h.clearRings();
      const card = await h.find(A.swapCard, { timeout: 60000 });
      await reveal(page, card, 0.02);
      cue("card");
      await h.ring(card, 10);
      await sleep(1800);
      await h.clearRings();

      // Sign each step in order. Receipt waits are cut in the edit (signing → signed cues per run).
      const steps = page.locator(A.step[0]);
      const n = await steps.count();
      cue("signing");
      for (let i = 0; i < n; i++) {
        const li = steps.nth(i);
        const b = li.locator(".st-btn");
        if (!(await b.isVisible())) continue;
        await reveal(page, li, 0.45);
        await h.cursorTo(b);
        await sleep(250);
        await page.evaluate(() => window.__vid.press(true));
        await b.click({ noWaitAfter: true });
        await page.evaluate(() => window.__vid.press(false));
        await page.waitForFunction((el) => el.classList.contains("ok") || el.classList.contains("bad"), await li.elementHandle(), { timeout: 240000 });
        await sleep(700);
      }
      const link = await h.find(A.stepLink, { timeout: 5000 }).catch(() => null);
      if (link) {
        const last = page.locator(A.stepLink[0]).last();
        await reveal(page, last, 0.5);
        await h.ring(last, 8);
        await sleep(1800);
        await h.clearRings();
      }
      cue("signed");
      await sleep(600);

      await h.zoomOut(700);
      await page.evaluate(() => window.scrollY && window.scrollTo(0, 0));
      cue("poemTyping");
      await h.type(A.input, cfg.prompts.sitePoem);
      await sleep(300);
      await page.keyboard.press("Enter");
      cue("poemSent");
      const answers = page.locator(A.answer[0]);
      const before = await answers.count();
      await page.waitForFunction(([sel, k]) => document.querySelectorAll(sel).length > k, [A.answer[0], before], { timeout: 60000 });
      cue("refused");
      const ans = answers.last();
      await sleep(1500);
      await reveal(page, ans, 0.4);
      await h.zoomOn(await h.find(A.section), 1.45, 900);
      await h.ring(ans, 8);
      await sleep(3000);
    },
    {
      setup: (context) =>
        installWallet(context, signer, {
          onSign: () => pageRef?.evaluate(() => window.__vid.caption("Test wallet signs", 2600)).catch(() => {}),
        }),
    },
  );
};

export default shot;
await runStandalone(import.meta, shot);
