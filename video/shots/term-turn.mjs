// Section 3: one line to add Hook Radar, then the same prompt, then the REAL captured run replayed
// (captured/find_route.jsonl from capture/capture.sh). The `claude mcp add` line is shown as text only.
import { statSync } from "node:fs";
import { join } from "node:path";
import { recordShot, runStandalone, pageUrl, sleep, cfg, VIDEO_DIR } from "../lib/rec.mjs";
import { claudeSteps } from "../lib/replay.mjs";

const shot = () => {
  const steps = claudeSteps();
  const when = statSync(join(VIDEO_DIR, "captured", "find_route.jsonl")).mtime.toISOString().slice(0, 10);
  return recordShot("term-turn", async ({ page, cue }) => {
    await page.goto(pageUrl("terminal.html"));
    await page.evaluate((w) => term.meta({ title: "~/demo — claude", src: `replay of a real claude -p run · ${w}` }), when);
    await page.evaluate(() => document.fonts.ready);
    await sleep(400);
    cue("ready");
    await sleep(500);
    await page.evaluate((l) => term.typeLine(l, { cps: 30, jitter: 25 }), cfg.mcpAddLine);
    cue("mcpAdded");
    await sleep(900);
    await page.evaluate((p) => term.typeLine(p, { kind: "box", cps: 18 }), cfg.prompts.claude);
    await page.evaluate(() => term.endTyping());
    cue("prompted");
    await sleep(700);

    let zoomedRoute = false;
    for (const st of steps) {
      if (st.kind === "tool") {
        await page.evaluate((s) => term.tool(s), st);
        if (st.tool === "find_route" && !zoomedRoute) {
          cue("findRoute");
          await sleep(300);
          await page.evaluate(() => term.zoom(term.last(".tool"), 1.55, 1000));
          await sleep(1600);
          await page.evaluate(() => term.zoom(null, 1, 800));
        } else await sleep(650);
      } else if (st.kind === "result") {
        await page.evaluate((s) => term.result(s.text, s.forTool === "find_route" ? 14 : 6), st);
        if (st.forTool === "find_route") {
          cue("pools");
          await sleep(500);
          await page.evaluate(() => term.zoom(term.last(".res"), 1.35, 1000));
          await page.evaluate(() => term.mark(/flagged|FLAGGED|1799(\.\d+)? ?bps|18(\.0+)?%/g, "bad"));
          cue("flagged");
          await sleep(2600);
          await page.evaluate(() => term.zoom(null, 1, 800));
          zoomedRoute = true;
        } else await sleep(1100);
      } else if (st.kind === "text") {
        cue("answer");
        await page.evaluate((t) => term.answer(t, 13), st.text);
        await page.evaluate(() => term.mark(/flagged|FLAGGED|18(\.0+)?%|eighteen percent/g, "bad"));
        await page.evaluate(() => term.mark(/plain pool|no hook|no-hook/g));
      }
    }
    cue("done");
    await sleep(3500);
  });
};

export default shot;
await runStandalone(import.meta, shot);
