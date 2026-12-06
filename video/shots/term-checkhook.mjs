// Section 5 quick cut: check_hook on the Base hook. Replays captured/check_hook.json: the exact
// command that was run and the server's real answer.
import { recordShot, runStandalone, pageUrl, sleep } from "../lib/rec.mjs";
import { checkHookCapture } from "../lib/replay.mjs";

const shot = () => {
  const c = checkHookCapture();
  if (c.isError) throw new Error("captured check_hook is an error; re-run capture/capture.sh --check-hook-only");
  return recordShot("term-checkhook", async ({ page, cue }) => {
    await page.goto(pageUrl("terminal.html"));
    await page.evaluate((w) => term.meta({ title: "~/demo — check_hook on Base", src: `replay of a real MCP call · ${w}` }), c.capturedAt.slice(0, 10));
    await page.evaluate(() => document.fonts.ready);
    await sleep(300);
    cue("ready");
    await page.evaluate((l) => term.typeLine(l, { cps: 90, jitter: 6 }), c.command);
    await page.evaluate(() => term.endTyping());
    cue("sent");
    await sleep(500);
    await page.evaluate((t) => term.result(t, 12), c.texts[0]);
    cue("result");
    await sleep(500);
    await page.evaluate(() => term.mark(/CLEAN/g));
    await sleep(700);
    await page.evaluate(() => term.mark(/replay, not on-chain proof|Information, not proof/g));
    cue("marked");
    await sleep(4500);
  });
};

export default shot;
await runStandalone(import.meta, shot);
