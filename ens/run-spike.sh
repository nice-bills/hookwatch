#!/usr/bin/env bash
# Run the ENSv2 spike against a throwaway anvil fork of Sepolia on port 8548.
# The spike registers a name, so it needs a fresh fork each time.
set -euo pipefail
export PATH="$HOME/.foundry/bin:$PATH"
cd "$(dirname "$0")"

RPC="${SEPOLIA_RPC:-https://ethereum-sepolia-rpc.publicnode.com}"
PORT="${ANVIL_PORT:-8548}"
LOG="${ANVIL_LOG:-/tmp/opencode/anvil-${PORT}.log}"

if cast chain-id --rpc-url "http://127.0.0.1:${PORT}" >/dev/null 2>&1; then
  echo "port ${PORT} is already in use; stop that anvil first (the spike needs a fresh fork)" >&2
  exit 1
fi

echo "starting anvil fork on ${PORT} (log: ${LOG})"
anvil --fork-url "$RPC" --port "$PORT" --chain-id 11155111 >"$LOG" 2>&1 &
APID=$!
trap 'kill "$APID" 2>/dev/null || true' EXIT

for _ in $(seq 1 90); do
  if cast chain-id --rpc-url "http://127.0.0.1:${PORT}" >/dev/null 2>&1; then break; fi
  sleep 1
done
cast chain-id --rpc-url "http://127.0.0.1:${PORT}" >/dev/null

ANVIL_RPC="http://127.0.0.1:${PORT}" bun src/spike.ts
