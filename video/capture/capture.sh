#!/usr/bin/env bash
# Captures REAL output for the terminal shots. Replays read only these files; nothing is typed in by hand.
#  1. claude -p with only the hookradar MCP server -> captured/find_route.jsonl (stream-json)
#  2. a direct MCP tools/call of check_hook on the Base hook -> captured/check_hook.json (+ the exact command)
# It does NOT run `claude mcp add` (that would change your Claude config); the video shows that line as text.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$HERE/../captured"
mkdir -p "$OUT"
source <(node --input-type=module -e "import c from '$HERE/../config.mjs'; console.log('PROMPT=' + JSON.stringify(c.prompts.claude)); console.log('MCP_URL=' + JSON.stringify(c.urls.mcp)); console.log('BASE_HOOK=' + JSON.stringify(c.baseHook));")

if [[ "${1:-}" != "--check-hook-only" ]]; then
  # Neutral working dir so no project CLAUDE.md or project MCP config is picked up.
  NEUTRAL="$(mktemp -d)"
  trap 'rm -rf "$NEUTRAL"' EXIT
  echo "→ claude -p (real run, uses your Claude plan)…"
  ( cd "$NEUTRAL" && claude -p "$PROMPT" \
      --mcp-config "$HERE/hookradar-mcp.json" --strict-mcp-config \
      --allowedTools "mcp__hookradar__*" \
      --disallowedTools "Bash Read Grep Glob Edit Write WebFetch WebSearch Task Agent" \
      --output-format stream-json --verbose ) > "$OUT/find_route.jsonl"
  node "$HERE/sanitize.mjs" "$OUT/find_route.jsonl"
  echo "  saved $(wc -l < "$OUT/find_route.jsonl") events → captured/find_route.jsonl"
fi

BODY="{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"check_hook\",\"arguments\":{\"hook\":\"$BASE_HOOK\",\"chain\":\"base\"}}}"
CMD="curl -s $MCP_URL -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '$BODY'"
echo "→ check_hook (direct MCP call)…"
RAW="$(bash -c "$CMD")"
node -e 'const [cmd, raw] = process.argv.slice(1); process.stdout.write(JSON.stringify({ command: cmd, raw, capturedAt: new Date().toISOString() }, null, 2))' "$CMD" "$RAW" > "$OUT/check_hook.json"
echo "  saved → captured/check_hook.json"
