// Section 2: split-screen "quoted vs settled" card for proof #4 (values from config.proof4).
import { recordShot, runStandalone, pageUrl, sleep, cfg } from "../lib/rec.mjs";

const shot = () =>
  recordShot("proof-card", async ({ page, cue }) => {
    await page.goto(pageUrl("proof-card.html"));
    await page.evaluate((p) => card.fill(p), cfg.proof4);
    await page.evaluate(() => document.fonts.ready);
    await sleep(500);
    cue("ready");
    await sleep(400);
    await page.evaluate(() => card.show("h"));
    await sleep(900);
    await page.evaluate(() => card.show("l"));
    cue("quoted");
    await sleep(2200);
    await page.evaluate(() => card.show("r"));
    cue("settled");
    await sleep(2200);
    await page.evaluate(() => card.show("g"));
    cue("gap");
    await sleep(1200);
    await page.evaluate(() => card.show("f"));
    await sleep(7000);
  });

export default shot;
await runStandalone(import.meta, shot);
