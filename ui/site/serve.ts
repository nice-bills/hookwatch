// Static server for dist/ (local checks and hosting). Usage: bun serve.ts [port]
import { join, normalize } from "node:path";

const root = join(import.meta.dir, "dist");
const port = Number(process.env.PORT ?? Bun.argv[2] ?? 4321);

Bun.serve({
  port,
  async fetch(req) {
    const path = normalize(decodeURIComponent(new URL(req.url).pathname)).replace(/^(\.\.[/\\])+/, "");
    const file = Bun.file(join(root, path.endsWith("/") ? `${path}index.html` : path));
    if (await file.exists()) return new Response(file);
    return new Response(Bun.file(join(root, "index.html")), { headers: { "content-type": "text/html" } });
  },
});
console.log(`Hook Watch site on http://localhost:${port}`);
