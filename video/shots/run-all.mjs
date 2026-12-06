// Records every shot in config.shots order, one browser at a time.
//   node shots/run-all.mjs                 all shots
//   node shots/run-all.mjs site-ask explorer   just these
import cfg from "../config.mjs";
import { closeBrowser, warmUp } from "../lib/rec.mjs";

const only = process.argv.slice(2);
const list = only.length ? only : cfg.shots;
console.log("warming up the Render services…");
await warmUp();
const failed = [];
for (const name of list) {
  console.log(`\n▶ ${name}`);
  try {
    const mod = await import(`./${name}.mjs`);
    await mod.default();
  } catch (e) {
    console.error(`✗ ${name}: ${e.message}`);
    failed.push(name);
  }
}
await closeBrowser();
if (failed.length) {
  console.error(`\nfailed: ${failed.join(", ")}`);
  process.exit(1);
}
console.log("\nall shots recorded → out/clips/. Next: ./build.sh");
