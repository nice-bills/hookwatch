# Governed wiring: implementation report

Status: implemented, tests green, typecheck green. **Nothing was sent on chain, no key was
created, no commit or push was made.**

Verified against the live chain (read-only): policy `0x222B4428A21f55616589A92c5061D34e3EF7DbCD`
reports `routineCap = 1e18` and `router = 0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732`; both
tokens report 18 decimals; the no-hook pool id matches the deployment bundle
(`0x3eab54…837df`) and quotes 0.1 hwETH → 0.100285 hwUSD; the flagged hook reads
`isFlagged = true` (5 shortfalls, worst 1799 bps).

## Files

| File | What it is |
|---|---|
| `governed/package.json` | Pins exactly `@bloxchain/sdk 2.0.2`, `@bloxchain/contracts 2.0.0`, `viem 2.58.10` (the `mcp` version). Scripts: `setup`, `routine`, `held`, `approve`, `cancel`, `rejected`, `status`, `test`, `typecheck`. |
| `governed/tsconfig.json` | Same compiler settings as `mcp/`. |
| `governed/README.md` | Actor model, env, run order, gas policy, the eight Bloxchain details the wiring depends on. |
| `src/config.ts` | Env + constants (policy, router, tokens, pools, selectors, operation types, role hash, gas policy), `computePoolId`, key-file loading. Keys never logged. |
| `src/abi.ts` | `HookRadarPolicy` ABI (functions, `GovernedSwap`, the three errors + three extras), quoter ABI, router record reads. |
| `src/gas.ts` | `padGas` (estimate × 2, 30M ceiling), `mintGas` (max of catalog and estimate × 2, clamped to `maxTxGas`). |
| `src/clients.ts` | Clients, official network/factory resolution, wrappers, definition-library addresses, the permissioned snapshot reader. |
| `src/wiring.ts` | The rulebook as data (`desiredWiring`) and the two pure planners (`planGuardActions`, `planRoleActions`) with the SDK encoders injected. |
| `src/account.ts` | Quote, swap calldata, contract-first meta-tx build + sign, estimate-then-send, receipt/inner-status reporting. |
| `src/record.ts` | `deployment.sepolia.json` read/merge/write, tx append, held-request bookkeeping. |
| `src/setup.ts` | Idempotent mint → guard batch → role batch → allowances → funding → balances/record. `--dry-run`. |
| `src/routine-swap.ts` | Agent signs `swapRoutine` 0.1 hwETH, broadcaster submits. Pre-checks cap, balance, allowance. |
| `src/held-swap.ts` | Agent calls `executeWithTimeLock` for 3 hwETH `swapReviewed`; prints txId, releaseTime, next commands. |
| `src/timelock.ts` | Shared approve/cancel: meta (default, early) and `--direct` (enforces `releaseTime`). |
| `src/approve.ts`, `src/cancel.ts` | Thin entry points for the two decisions. |
| `src/rejected.ts` | Mined `NoPermission` revert (fixed 3M gas, no simulation), `HookFlagged`, `OverRoutineCap` — the last two decoded from the FAILED inner records. |
| `src/status.ts` | JSON: account, roles/grants, pending queue with `releaseTime`, governed swaps, recorded hashes, held requests. |
| `test/config.test.ts` | Selectors, pool ids vs the live bundle, defaults/overrides, key files. |
| `test/gas.test.ts` | multiply/cap/clamp rules. |
| `test/wiring.test.ts` | Rulebook shape, handler halves, fresh/idempotent/changed/non-revocable planning, encodings decoded back. |
| `test/account.test.ts` | Swap calldata (inline struct), meta-tx build/sign with a mocked account (real ECDSA, no network), estimate×2 send, inner-report, policy error decoding. |
| `test/record.test.ts` | Record round-trip, merge, held requests, bad version. |
| `test/status.test.ts` | Rules in plain words, bigint-safe JSON, status names. |

## Exact run order

```bash
cd /home/bills/code/hookwatch/governed
bun install
bun test && bunx tsc --noEmit        # 46 pass, typecheck clean

export OWNER_KEY_FILE=/secure/owner.key
export AGENT_KEY_FILE=/secure/agent.key
export BROADCASTER_KEY_FILE=/secure/relayer.key
# optional: SEPOLIA_RPC_URL, POLICY_ADDRESS, ACCOUNT_ADDRESS, FUND_ACCOUNT=false

bun run setup --dry-run   # optional: prints mint + 7 guard actions + 11 role actions + 2 allowances
bun run setup             # mint, wiring, allowances, 10 hwETH top-up; writes deployment.sepolia.json
bun run routine           # ALLOWED: 0.1 hwETH -> hwUSD
bun run held              # HELD: 3 hwETH swapReviewed, prints txId N
bun run approve N         # owner approves early (meta)   [bun run approve N --direct after releaseTime]
bun run cancel N          # or the owner cancels (use a second held request)
bun run rejected          # 1 mined revert + HookFlagged + OverRoutineCap
bun run status            # JSON for the MCP server and the site
```

`setup` is safe to re-run: it reads schemas, whitelists, roles, grants and allowances first and
sends only what is missing. Every tx hash is printed with `https://sepolia.etherscan.io/tx/…`,
every write waits for its receipt, and config batches are rejected as "done" only if the inner
record is `COMPLETED`.

## Doc ambiguities resolved

1. **"swapReviewed: `EXECUTE_TIME_DELAY_REQUEST` only" is not sufficient on its own.**
   `EngineBlox._validateExecutionAndHandlerPermissions` checks the *execution* selector
   (`swapReviewed`) **and** the *handler* selector the call arrives through
   (`executeWithTimeLock`). `flowReadiness` only probes the execution selector, so following it
   alone produces a correctly-shaped rulebook that reverts `NoPermission(agent)`. The agent
   therefore also gets `EXECUTE_TIME_DELAY_REQUEST` on `executeWithTimeLock`, and — for the
   routine path — `SIGN_META_REQUEST_AND_APPROVE` on `requestAndApproveExecution`. Same for the
   broadcaster's `EXECUTE_META_*` counterpart (already in the defaults, left alone).
   Tested in `test/wiring.test.ts` ("the handler halves are wired, or every request reverts
   `NoPermission`").

2. **"The owner keeps approve and cancel on time-delay requests and the meta-approve path."**
   Both paths need a grant on the *execution* selector, not just the handler:
   `SIGN_META_APPROVE`, `SIGN_META_CANCEL`, `EXECUTE_TIME_DELAY_APPROVE`,
   `EXECUTE_TIME_DELAY_CANCEL` on `swapReviewed`; the handler-side grants ship with the account.
   `approve`/`cancel` default to the meta path (no release-time check, so the owner can approve
   early) and accept `--direct` to exercise the timelock-enforcing path.

3. **The allowance is an `approve` the account makes, so it needs a schema.**
   `approve(address,uint256)` is not a built-in GuardController schema (only
   `ERC20_TRANSFER_SELECTOR`, i.e. `transfer`, is). It is registered at runtime with
   `SIGN_META_REQUEST_AND_APPROVE` + `EXECUTE_META_REQUEST_AND_APPROVE`, whitelisted on the two
   tokens only, and executed as an owner-signed request-and-approve (broadcaster submits). That
   is also what makes "the owner runs approve(policy, max) from the account" possible without
   waiting a day.

4. **Gas: three different rules were in play.** The catalog's mint limit (100M on Sepolia today)
   vs. "estimate × 2 with a 30M ceiling" vs. a fixed limit for the deliberate revert. Resolution:
   every ordinary write is `min(estimate × 2, 30M)`; the mint is
   `min(max(catalog, estimate × 2), network maxTxGas)` (30M would fail a 76M mint); only
   `rejected.ts` case 1 uses a fixed 3M with no simulation, because the point is a mined revert.

5. **The inner `gasLimit` is a cap, not a cost.** Batch and swap `INNER_*_GAS` were raised
   (20M / 8M) so an inner record cannot run out of gas while the outer receipt still says
   `success`; the outer estimate is what is actually paid.

6. **`roleConfigBatchRequestAndApprove` does not use the guard's selectors.** It has its own
   `ROLE_CONFIG_BATCH` operation type and `executeRoleConfigBatch` handler; the meta-tx must bind
   `handlerSelector == msg.sig` or the account reverts on handler binding. `setup` uses
   `RUNTIME_RBAC_*` constants for that batch and `GUARD_CONTROLLER_*` for the guard batch.

7. **Rejections 2 and 3 cannot be "role refusals".** If the agent lacked permission the account
   would revert `SignerNotAuthorized` and hide the policy's rule. Both go through the real meta
   path so the account accepts the intent and the **policy** refuses it (`HookFlagged`,
   `OverRoutineCap`), recorded as `FAILED` inner records inside successful outer transactions.

8. **A mined config batch is not a result.** `setup` treats a batch as done only when
   `readInnerOutcomes` shows `COMPLETED`, and it refuses to add a grant twice (it reads the
   current grants and plans REMOVE + ADD only when a bitmap must change).

## Notes / residuals

- `governed/deployment.sepolia.json` is created by `setup` on its first real run; it is not
  committed yet because nothing has been sent.
- If the mint pre-flight fails on a gateway that refuses `eth_call` at the catalog gas, set
  `MINT_SIMULATION_MODE=warn-only` (documented in the README) — the SDK's strict default is kept.
- `status` reads role-gated views with `readAs` (the owner), because `from = 0x0` is refused
  `NoPermission(0x0)`; its log scan is bounded and any RPC range error is reported in `errors`
  rather than thrown.
