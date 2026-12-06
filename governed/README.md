# Governed trading agent (Bloxchain)

Hook Radar's trading agent holds no funds and has no unchecked power. The tokens sit in a
Bloxchain **BasicAccount** on Sepolia; the agent can *sign* a routine swap and *request* a
reviewed one, and only a **human owner** can approve or cancel anything held. A **broadcaster**
submits signed meta-transactions and decides nothing.

```
owner EOA ──signs──▶ meta-tx ──▶ broadcaster EOA ──submits──▶ BasicAccount
                                                                │  guard + role rules
agent EOA ──signs──▶ meta-tx ────────────────────────────────────┤  (whitelists, grants)
                                                                ▼
                                                   HookRadarPolicy (capped routine,
                                                   human-reviewed, flagged-hook refusal)
```

The policy (`contracts/src/governed/HookRadarPolicy.sol`, deployed at
`0x222B4428A21f55616589A92c5061D34e3EF7DbCD`) is the only contract the account may trade
through. It pulls the input token from the account, approves the router for exactly that amount,
swaps in Hook Radar's Protect mode, and returns every unit of output to the account.

## Setup

```bash
cd governed
bun install
```

Every actor is a key file. No key is ever pasted into a shell or printed; the scripts read
`0x`-prefixed 32-byte hex and only ever log addresses.

```bash
export OWNER_KEY_FILE=/secure/owner.key            # human owner
export AGENT_KEY_FILE=/secure/agent.key            # the trading agent
export BROADCASTER_KEY_FILE=/secure/relayer.key    # submits, has no authority

# optional
export SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com
export POLICY_ADDRESS=0x222B4428A21f55616589A92c5061D34e3EF7DbCD
export ACCOUNT_ADDRESS=0x...        # reuse a minted account instead of the record
export FUND_ACCOUNT=false           # skip topping the account up with 10 hwETH
export INNER_SWAP_GAS=8000000       # gas the account forwards to the policy (a cap, not a cost)
export INNER_BATCH_GAS=20000000     # gas for a guard/role config batch (a cap, not a cost)
export INNER_APPROVE_GAS=1000000    # gas for an ERC-20 approve
export MINT_SIMULATION_MODE=strict  # warn-only when a gateway rejects eth_call at the mint gas
```

`deployment.sepolia.json` is written by `setup` and read by everything else: account, actors,
policy, router, pools, role hash, selectors, operation types, transaction hashes and the held
queue. Commit it after a real run — it holds no secrets.

## Run order

```bash
bun run setup      # mint + wiring + allowances + funding (idempotent: re-run to converge)
bun run routine    # ALLOWED: agent signs, broadcaster executes, policy swaps within the cap
bun run held       # HELD:    agent requests swapReviewed (3 hwETH, over the cap) -> prints txId
bun run approve <txId>            # owner approves early via meta-approve (broadcaster submits)
bun run approve <txId> --direct   # owner approves directly after releaseTime (enforces the delay)
bun run cancel  <txId>            # owner cancels instead (meta, early)
bun run cancel  <txId> --direct   # owner cancels directly
bun run rejected   # three refusals, each with a receipt
bun run status     # account, rules, pending queue and swaps as JSON
```

Add `--dry-run` to any of them to build and print the calls without sending. A dry run needs no
key files; it falls back to the documented addresses and says so.

`setup` is safe to re-run: it reads the schemas, whitelists, roles and grants first and sends
only what is missing, and a token allowance that is already max is left alone. It also tops the
account up to 10 hwETH from the owner EOA when the account is short.

## What each script proves

| Script | On-chain claim |
|---|---|
| `setup` | The account is a `BasicAccount` clone of the official factory, owned by the owner, with the exact rulebook below. |
| `routine` | The agent alone (no human) can move 0.1 hwETH through the policy, capped and on a known-safe pool. |
| `held` | The same agent *cannot* move 3 hwETH without a human: the request is recorded `PENDING` with a 1-day `releaseTime`. |
| `approve` | The owner can approve early (the meta-approve path does not check `releaseTime`, by design) or after the delay via the direct path. |
| `cancel` | The owner can cancel a held request; nothing executes. |
| `rejected` | A mined revert (`NoPermission`), a `HookFlagged` refusal, and an `OverRoutineCap` refusal. |

The rulebook, in one place (`src/wiring.ts`):

- **Fragment schemas:** `swapRoutine`, `swapReviewed` and `approve(address,uint256)` are
  registered at runtime; targets are whitelisted per selector (the policy for the two swaps, the
  two tokens for `approve`).
- **`HOOKRADAR_AGENT`:** `SIGN_META_REQUEST_AND_APPROVE` on `swapRoutine` (someone else submits,
  so the swap runs at once); `EXECUTE_TIME_DELAY_REQUEST` on `swapReviewed` (the request is
  held).
- **`OWNER_ROLE`:** `SIGN_META_APPROVE` / `SIGN_META_CANCEL` and the direct
  `EXECUTE_TIME_DELAY_APPROVE` / `EXECUTE_TIME_DELAY_CANCEL` on `swapReviewed`, plus
  `SIGN_META_REQUEST_AND_APPROVE` on `approve` for the allowance.
- **`BROADCASTER_ROLE`:** only the matching `EXECUTE_META_*` actions.

## Gas

Sepolia is currently charging roughly ten times the usual gas per operation (a plain ETH
transfer lands around 207k). Nothing is hard-coded:

- every write is estimated with `eth_estimateGas` and sent at **estimate × 2**, capped at **30M**;
- the **mint** is sent at `max(catalog sendWithGasLimit, estimate × 2)`, clamped to the network's
  declared `maxTxGas` (100M on Sepolia);
- the deliberately reverted demo transaction in `rejected.ts` is the one exception: a fixed 3M
  limit with no estimation, so the revert is mined instead of caught before it is sent.

The `INNER_*_GAS` values are the *cap* the account forwards to the target, not a cost; raising
them costs nothing and protects a batch from an out-of-gas inner record. If the mint pre-flight
fails on a gateway that refuses `eth_call` at the catalog gas but would accept the send, set
`MINT_SIMULATION_MODE=warn-only` (or point `SEPOLIA_RPC_URL` at an RPC that accepts it).

## Bloxchain details this wiring had to get right

Each of these is a place where the obvious reading is wrong; the code and the tests name them.

1. **A grant needs both halves.** `_validateExecutionAndHandlerPermissions` checks the
   *execution* selector (e.g. `swapRoutine`) **and** the *handler* selector the call arrives
   through (`requestAndApproveExecution`, `executeWithTimeLock`). `flowReadiness` only probes the
   execution selector, so the agent also gets
   `SIGN_META_REQUEST_AND_APPROVE` on `requestAndApproveExecution` and
   `EXECUTE_TIME_DELAY_REQUEST` on `executeWithTimeLock`. Without those, every request reverts
   `NoPermission(agent)`.
2. **A whitelist is not a permission.** Schemas, targets and grants are three separate things
   configured by two batches; `setup` sends both.
3. **A mined receipt is not a result.** A config batch can mine `success` and record `FAILED`
   inside; `setup` and the swaps read the inner `TxStatus` and refuse to call that done.
4. **Meta-approve is not the timelock.** `approveTimeLockExecutionWithMetaTx` deliberately skips
   `releaseTime`, which is what lets a human approve early. The direct
   `approveTimeLockExecution` enforces it; both grants exist so either path is available.
5. **A registered schema cannot gain actions.** `REGISTER_FUNCTION` has no "update"; a selector
   registered with the wrong action bitmap is fixed only by unregister + register, which drops
   every grant. The planner warns instead of spending gas on `ResourceAlreadyExists`.
6. **`roleConfigBatchRequestAndApprove` is not submitted with the guard's selectors.** It has its
   own `ROLE_CONFIG_BATCH` operation type and `executeRoleConfigBatch` handler; mixing them
   reverts on handler binding.
7. **Role config batches are ordered.** `CREATE_ROLE` → `ADD_WALLET` → `ADD_FUNCTION_TO_ROLE`,
   and a changed grant is `REMOVE_FUNCTION_FROM_ROLE` + `ADD_FUNCTION_TO_ROLE` in the same batch.
8. **The mint must be sent by the owner EOA itself.** The factory reverts `RestrictedOwner`
   unless `msg.sender == initialOwner`; a relayer cannot mint for you.

## Tests

```bash
bun test          # 46 tests, no network
bunx tsc --noEmit
```

The tests cover the rulebook (every grant, the handler halves, no execution permission for the
agent), both planners (fresh, idempotent, changed-grant and non-revocable cases), the encoders
decoding back to the values the contracts expect, the pool ids against the live deployment, gas
sizing including the mint clamp, meta-transaction signing against a mocked account (real ECDSA,
offline), policy revert decoding, the record file and the status document. Clients are mocks;
wallets sign locally over a transport that throws, so a network call in a test would fail it.
