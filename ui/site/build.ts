// Builds the static site into dist/.
// - Bundles src/main.ts (which uses the Hook Watch SDK in ../../sdk/src) for the browser.
// - Writes a slim copy of the Base scan result (forensics/out/base-scan-wide.json).
// The page itself reads Sepolia live; only the Base scan is a bundled file, because it is an
// off-chain replay with a fixed block window, not chain state.
import { mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const dist = join(here, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// Base scan → slim JSON
const scan = JSON.parse(readFileSync(join(repo, "forensics/out/base-scan-wide.json"), "utf8"));
const slim = {
  generatedAt: scan.generatedAt,
  label: scan.label,
  chainId: scan.chainId,
  blockRange: scan.blockRange,
  pool: scan.poolTotals,
  user: scan.totals,
  hooks: (scan.hooks as any[]).map((h) => ({
    hook: h.hook.toLowerCase(),
    pool: h.poolStatus,
    user: h.status,
    swaps: h.swapsChecked,
  })),
};
writeFileSync(join(dist, "base-scan.json"), JSON.stringify(slim));

// Every viem import (the SDK's included) resolves to this package's single copy.
const viemRoot = join(here, "node_modules");
const result = await Bun.build({
  entrypoints: [join(here, "src/main.ts")],
  outdir: dist,
  target: "browser",
  minify: true,
  sourcemap: "linked",
  naming: "app.js",
  plugins: [
    {
      name: "one-viem",
      setup(build) {
        build.onResolve({ filter: /^viem(\/.*)?$/ }, (args) => ({
          path: Bun.resolveSync(args.path, viemRoot),
        }));
      },
    },
  ],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

for (const f of ["index.html", "styles.css", "favicon.svg"]) copyFileSync(join(here, f), join(dist, f));
const kb = (p: string) => (Bun.file(join(dist, p)).size / 1024).toFixed(0);
console.log(`built dist/ · app.js ${kb("app.js")} KB · base-scan.json ${kb("base-scan.json")} KB`);
