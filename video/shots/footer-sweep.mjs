// Section 6: the site footer's lime HOOK RADAR wordmark sweeping in (the site's own animation).
import { recordShot, runStandalone, sleep, cfg } from "../lib/rec.mjs";

const shot = () =>
  recordShot("footer-sweep", async ({ page, cue, h }) => {
    await page.goto(cfg.urls.site, { waitUntil: "domcontentloaded", timeout: 60000 });
    await h.ready(600);
    // Jump past the pinned story section to just above the footer (off camera), then scroll the last
    // stretch on camera so the site's own wordmark animation plays.
    const word = await h.find(cfg.sel.footer.word, { visible: false });
    // Stop 1.3 viewports above the wordmark so its reveal has not fired yet.
    await word.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - innerHeight * 1.3));
    await sleep(1800);
    const seen = await word.evaluate((el) => el.classList.contains("seen"));
    if (seen) console.log("  ! wordmark already revealed before the camera reached it");
    cue("ready");
    await page.mouse.move(960, 500);
    await h.scrollTo(word, { at: 0.62, settle: 200 });
    cue("word");
    await sleep(3800);
  });

export default shot;
await runStandalone(import.meta, shot);
