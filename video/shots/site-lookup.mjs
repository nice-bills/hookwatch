// Section 5: look up the planted hook's ENS name; FLAGGED and the raw ENS record underneath.
import { recordShot, runStandalone, sleep, cfg } from "../lib/rec.mjs";

const S = cfg.sel.lookup;

const shot = () =>
  recordShot("site-lookup", async ({ page, cue, h }) => {
    // First lookup URL that actually has the lookup form wins (layout is moving).
    for (const u of cfg.urls.lookup) {
      await page.goto(u, { waitUntil: "domcontentloaded", timeout: 60000 });
      await h.ready(300);
      if (await h.find(S.result, { visible: false, timeout: 4000 }).catch(() => null)) break;
    }
    const input = await h.scrollTo(S.input, { at: 0.3 });
    cue("ready");
    await h.click(S.input);
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
    await sleep(300);
    await h.type(S.input, cfg.plantedHookEns, { clickFirst: false, min: 22, spread: 26 });
    await sleep(350);
    // explorer.html has no button: Enter runs the check. Older layouts had a Check button.
    const btn = await h.find(S.submit, { timeout: 800 }).catch(() => null);
    if (btn) await h.click(S.submit);
    else await page.keyboard.press("Enter");
    cue("sent");
    const verdict = await h.find(S.verdict, { timeout: 45000 });
    await h.waitStill(verdict, 900);
    cue("result");
    await h.scrollTo(verdict, { at: 0.45, settle: 300 });
    await h.zoomOn(verdict, 1.45, 1000);
    await h.ring(verdict, 12);
    await sleep(1600);
    await h.clearRings();
    const raw = await h.find(S.raw);
    await h.ring(raw, 10);
    cue("raw");
    await sleep(2200);
    await h.clearRings();
    await h.zoomOut(800);
    await sleep(1200);
  });

export default shot;
await runStandalone(import.meta, shot);
