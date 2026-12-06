// Section 1 (and the section-2 cut-back still): the prompt types itself, then freezes before the answer.
import { recordShot, runStandalone, pageUrl, sleep, cfg } from "../lib/rec.mjs";

const shot = () =>
  recordShot("term-question", async ({ page, cue }) => {
    await page.goto(pageUrl("terminal.html"));
    await page.evaluate(() => term.meta({ title: "~/demo — claude", src: "your prompt" }));
    await page.evaluate(() => document.fonts.ready);
    await sleep(400);
    cue("ready");
    await sleep(700);
    await page.evaluate((p) => term.typeLine(p, { kind: "box", cps: 15 }), cfg.prompts.claude);
    cue("typed");
    await sleep(6500); // frozen frame, caret blinking: the question hangs
  });

export default shot;
await runStandalone(import.meta, shot);
