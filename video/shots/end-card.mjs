// Section 6: end card. Wordmark sweep, the one-line retell, the one-line install, the links.
import { recordShot, runStandalone, pageUrl, sleep, cfg } from "../lib/rec.mjs";

const shot = () =>
  recordShot("end-card", async ({ page, cue }) => {
    await page.goto(pageUrl("end-card.html"));
    await page.evaluate(() => document.fonts.ready);
    await sleep(400);
    cue("ready");
    await sleep(300);
    await page.evaluate(() => endcard.show("w"));
    await sleep(1600);
    await page.evaluate(() => endcard.show("t"));
    cue("retell");
    await sleep(3600);
    await page.evaluate(() => endcard.show("c"));
    await page.evaluate((l) => endcard.type(l, 34), cfg.mcpAddLine);
    cue("cmd");
    await sleep(600);
    await page.evaluate(() => { endcard.show("k"); endcard.show("b"); });
    await sleep(4500);
  });

export default shot;
await runStandalone(import.meta, shot);
