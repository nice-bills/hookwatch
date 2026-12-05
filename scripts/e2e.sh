#!/usr/bin/env bash
# Full local run on a Sepolia fork: deploy -> agents (proof) -> ENS names from the real router
# -> keeper -> lookup -> trader again, now reading ENS. Uses only anvil test keys.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.foundry/bin:$PATH"

PORT="${E2E_PORT:-8549}"
RPC="http://127.0.0.1:$PORT"
FORK_URL="${FORK_URL:-$(jq -r .forkRpc config/sepolia.json)}"
FORK_BLOCK="${FORK_BLOCK:-12275130}"   # pinned so runs are repeatable
ANVIL_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
LOG_DIR="${LOG_DIR:-logs/e2e}"
mkdir -p "$LOG_DIR"
LOG_DIR="$(cd "$LOG_DIR" && pwd)"

# The deploy step writes deployments/11155111.json, which holds the real Sepolia
# deployment. Keep a copy and put it back on exit so a fork run never clobbers it.
DEPLOY_FILE=deployments/11155111.json
# Fixed backup path: if an earlier run was killed before restoring, its backup is the
# real file, so put it back first instead of backing up fork addresses as "real".
DEPLOY_BACKUP="$LOG_DIR/deploy-backup.json"
if [ -f "$DEPLOY_BACKUP" ]; then
  echo "restoring $DEPLOY_FILE from an interrupted earlier run"
  mv "$DEPLOY_BACKUP" "$DEPLOY_FILE"
fi
if [ -f "$DEPLOY_FILE" ]; then cp "$DEPLOY_FILE" "$DEPLOY_BACKUP"; else DEPLOY_BACKUP=""; fi
restore() {
  if [ -n "${ANVIL_PID:-}" ]; then kill "$ANVIL_PID" 2>/dev/null || true; fi
  if [ -n "$DEPLOY_BACKUP" ]; then mv "$DEPLOY_BACKUP" "$DEPLOY_FILE"; fi
}
trap restore EXIT

anvil --fork-url "$FORK_URL" --fork-block-number "$FORK_BLOCK" --port "$PORT" >"$LOG_DIR/anvil.log" 2>&1 &
ANVIL_PID=$!
for _ in $(seq 1 60); do cast block-number --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 1; done

step() { printf '\n=== %s ===\n' "$1"; }

step "1. deploy tokens, hooks, pools, Hook Radar"
forge script contracts/script/Deploy.s.sol:DeployScript --rpc-url "$RPC" --broadcast \
  --private-key "$ANVIL_KEY" --out out-e2e --cache-path cache-e2e >"$LOG_DIR/deploy.log" 2>&1
HW=$(jq -r .hookWatch deployments/11155111.json)
echo "Hook Radar $HW (local fork, not live Sepolia)"

(cd agents && bun install --silent >/dev/null)
(cd ens && bun install --silent >/dev/null)

step "2. canary + trader (on-chain records only)"
(cd agents && RPC_URL="$RPC" bun src/demo.ts --no-ens --no-llm | grep '^\[')

step "3. ENSv2 names for the real router"
(cd ens && RPC_URL="$RPC" HOOKWATCH_ADDRESS="$HW" bun src/setup.ts 2>&1 | tee "$LOG_DIR/setup.log" | grep '^\[setup\]')

step "4. keeper mirrors every hook into ENS"
(cd ens && RPC_URL="$RPC" HOOKWATCH_ADDRESS="$HW" bun src/keeper.ts 2>&1 | tee "$LOG_DIR/keeper.log" | grep -v '^ *$')

step "5. lookup by ENS name"
for h in $(jq -r '.hooks[].address' deployments/11155111.json); do
  (cd ens && RPC_URL="$RPC" bun src/lookup.ts "$h" | grep -E '"(name|status)"')
done

step "6. trader again, now reading ENS"
(cd agents && RPC_URL="$RPC" ENS_RPC_URL="$RPC" bun src/demo.ts --no-llm | grep '^\[')

echo
echo "E2E OK"
