// Section 5: Hook Explorer: search box, the registry list (Sepolia), then the Base hooks.
import { recordShot, runStandalone, sleep, cfg } from "../lib/rec.mjs";

const E = cfg.sel.explorer;

const shot = () =>
  recordShot("explorer", async ({ page, cue, h }) => {
    await page.goto(cfg.urls.explorer, { waitUntil: "domcontentloaded", timeout: 60000 });
    await h.ready(500);
    await h.find(E.sepoliaCard, { timeout: 30000 });
    await h.find(E.baseCard, { timeout: 30000 });
    await sleep(800);
    cue("ready");
    const search = await h.find(E.search);
    await h.cursorTo(search);
    await h.ring(search, 8);
    await sleep(1500);
    await h.clearRings();
    // Registry list: both listed Sepolia hooks.
    const sep = await h.scrollTo(E.sepolia, { at: 0.18 });
    await h.ring(sep, 10);
    cue("registry");
    await sleep(3800);
    await h.clearRings();
    // Base: replay data, not proof.
    const base = await h.scrollTo(E.base, { at: 0.12 });
    cue("base");
    const head = page.locator(`${E.base[0]} .ex-sec-h`).first();
    if (await head.count()) await h.ring(head, 10);
    await sleep(3000);
    await h.clearRings();
    await page.mouse.move(1180, 640);
    for (let i = 0; i < 14; i++) { await page.mouse.wheel(0, 60); await sleep(60); }
    await sleep(2200);
  });

export default shot;
await runStandalone(import.meta, shot);
