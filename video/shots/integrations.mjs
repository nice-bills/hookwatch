// Section 6 montage: the integrations list, read from docs/INTEGRATIONS.md headings at record time.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { recordShot, runStandalone, pageUrl, sleep, VIDEO_DIR } from "../lib/rec.mjs";

export function integrationItems() {
  const md = readFileSync(join(VIDEO_DIR, "..", "docs", "INTEGRATIONS.md"), "utf8");
  return [...md.matchAll(/^## (.+)$/gm)]
    .map((m) => m[1])
    .filter((t) => !/^Environment/i.test(t))
    .map((t) => {
      const v = t.match(/\(`([^`]+)`\s*([^)]*)\)/);
      return { name: t.replace(/\s*\(.*\)\s*$/, ""), ver: v ? `${v[1]} ${v[2]}`.trim() : t.match(/\((.*)\)/)?.[1] ?? "" };
    });
}

const shot = () =>
  recordShot("integrations", async ({ page, cue }) => {
    await page.goto(pageUrl("integrations.html"));
    await page.evaluate((it) => integ.fill(it), integrationItems());
    await page.evaluate(() => document.fonts.ready);
    await sleep(300);
    cue("ready");
    const n = await page.evaluate(() => document.querySelectorAll("#u li").length);
    for (let i = 0; i < n; i++) { await page.evaluate((i) => integ.show(i), i); await sleep(220); }
    await sleep(2200);
  });

export default shot;
await runStandalone(import.meta, shot);
