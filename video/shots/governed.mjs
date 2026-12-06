// Section 4b: Governed agent page (Bloxchain): key cards, rules, then the activity list.
import { recordShot, runStandalone, sleep, cfg } from "../lib/rec.mjs";

const shot = () =>
  recordShot("governed", async ({ page, cue, h }) => {
    await page.goto(cfg.urls.explorer.replace("explorer.html", "governed.html"), { waitUntil: "domcontentloaded", timeout: 60000 });
    await h.ready(500);
    await h.find([".gv-roles"], { timeout: 30000 });
    await h.find(["#activity .gv-badge", ".gv-list .gv-badge"], { timeout: 30000 });
    await sleep(800);
    cue("ready");
    const roles = await h.scrollTo([".gv-roles"], { at: 0.25 });
    await h.ring(roles, 10);
    cue("keys");
    await sleep(5000);
    await h.clearRings();
    const paths = await h.scrollTo([".gv-paths"], { at: 0.2 });
    await h.ring(paths, 10);
    cue("rules");
    await sleep(4000);
    await h.clearRings();
    const act = await h.scrollTo(["#activity"], { at: 0.08 });
    cue("activity");
    const allowed = page.locator(".gv-badge.allowed").first();
    if (await allowed.count()) { await h.cursorTo(allowed); await h.ring(allowed, 8); }
    await sleep(3500);
    await h.clearRings();
    const held = page.locator(".gv-badge.held").first();
    if (await held.count()) { await h.cursorTo(held); await h.ring(held, 8); }
    await sleep(3500);
    await h.clearRings();
    await page.mouse.move(960, 600);
    for (let i = 0; i < 10; i++) { await page.mouse.wheel(0, 60); await sleep(60); }
    cue("rejected");
    const rej = page.locator(".gv-badge.rejected");
    const n = await rej.count();
    for (let i = 0; i < n; i++) { await h.ring(rej.nth(i), 8); await sleep(1200); }
    await sleep(2500);
    await h.clearRings();
  });

export default shot;
await runStandalone(import.meta, shot);
