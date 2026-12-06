// Keeps only the events the replay shows (assistant/user turns) and drops ids that tie the file to a
// local session. Event content is kept byte-for-byte; whole unshown events are removed, nothing is edited.
import { readFileSync, writeFileSync } from "node:fs";
const f = process.argv[2];
const out = readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l))
  .filter((j) => j.type === "assistant" || j.type === "user")
  .map(({ session_id, uuid, parent_tool_use_id, ...j }) => j);
const s = out.map((j) => JSON.stringify(j)).join("\n") + "\n";
for (const bad of ["/home/", "/tmp/", ".claude"]) if (s.includes(bad)) throw new Error(`sanitize: ${bad} still in ${f}`);
writeFileSync(f, s);
console.log(`sanitized ${f}: kept ${out.length} turns`);
