# Governed trading agent on Bloxchain (spec)

Goal (Bloxchain prize: "Best Governed Agentic App"): Hook Radar's trading agent never holds funds or unchecked power. Its tokens sit in a Bloxchain **BasicAccount** on Sepolia (official deployment, `@bloxchain/contracts` 2.0.0 + `@bloxchain/sdk` 2.0.2, catalog createx-v1.1.0, BasicFactory 0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8). Rules are enforced on chain by Bloxchain roles plus our policy contract that reads Hook Radar's on-chain records.

Bloxchain docs (local copy): governed/bloxchain-docs/ (start with getting-started.md, account-pattern.md, guard-controller.md, runtime-rbac.md, five-things-the-revert-will-teach-you.md). Source: https://github.com/PracticalParticle/Bloxchain-Protocol

## Actors (three separate keys, nobody holds unchecked control)
- **Owner (human):** approves or cancels held actions. Key file `OWNER_KEY_FILE`.
- **Agent:** the AI trading agent. Can only *request* swaps. Key file `AGENT_KEY_FILE`.
- **Broadcaster (relayer):** submits signed meta-transactions; has no authority of its own. Key file `BROADCASTER_KEY_FILE`.
Key files hold a 0x private key. Scripts read them by path from env and never print them.

## Policy contract: `contracts/src/governed/HookRadarPolicy.sol`
Constructor `(IHookWatch router, uint128 routineCap)`; router = 0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732.
- `swapRoutine(PoolKey key, bool zeroForOne, uint128 amountIn, uint256 minOut) returns (uint256 settled)`: reverts unless `amountIn <= routineCap` AND the pool is "known-safe": no hook (`key.hooks == 0`) or the router's record for the hook shows ≥1 clean swap and 0 shortfalls (`router.record(hook)`; check `IHookWatch` for field names).
- `swapReviewed(...same args...)`: no cap and no known-safe requirement, for actions a human approved.
- Both: revert if `router.isFlagged(hook)`; always call `router.guardedSwap(key, zeroForOne, amountIn, minOut, Mode.Protect, "")`; pull `amountIn` of the input token from `msg.sender` (transferFrom), approve the router, swap, and send all output back to `msg.sender`. No funds stay in the policy. Custom errors: `OverRoutineCap`, `HookNotKnownSafe`, `HookFlagged`. Event `GovernedSwap(account, hook, route /*0 routine, 1 reviewed*/, amountIn, settled)`.
- Foundry tests in `contracts/test/HookRadarPolicy.t.sol` with mocks: cap, flagged, unknown hook, routine OK, reviewed OK over cap, output returned, nothing left in policy.

## Bloxchain wiring (TypeScript, `governed/`)
- `setup.ts`:
  - Mint a BasicAccount (initialOwner = owner, broadcaster = broadcaster, recovery = owner, timelock 1 day) using the official factory.
  - Register the policy functions `swapRoutine(...)` and `swapReviewed(...)`, and `approve(address,uint256)` for the two tokens.
  - Whitelist the targets: the policy for both swap selectors, and the hwETH/hwUSD tokens for `approve` only.
  - Create role `HOOKRADAR_AGENT` with the agent wallet:
    - `swapRoutine`: the meta sign permission only. The agent signs and the broadcaster executes, so the swap runs at once.
    - `swapReviewed`: `EXECUTE_TIME_DELAY_REQUEST` only. The request is held.
  - The owner keeps approve and cancel on time-delay requests and the meta-approve path (so the owner can approve before the 1-day delay).
  - The owner runs `approve(policy, max)` on both tokens from the account.
  - Write the addresses and ids to `governed/deployment.sepolia.json`.
- `routine-swap.ts`: the agent signs a meta-tx for `swapRoutine` (0.1 hwETH → hwUSD on the no-hook pool) and the broadcaster submits it → **allowed** on chain.
- `held-swap.ts`: the agent requests `swapReviewed` (3 hwETH, over the cap) with time delay → **held**; prints the txId.
- `approve.ts <txId>` / `cancel.ts <txId>`: the owner approves via meta-approve (the broadcaster submits) or cancels.
- `rejected.ts`: three **rejected on chain** attempts, each printing the revert reason and tx hash where a tx is mined:
  1. The agent tries `transfer(attacker, amount)` on hwETH through the account (not whitelisted / no permission).
  2. The agent tries `swapRoutine` through the planted flagged hook 0x191339C561F3cd9e05e71C235859467F3d544044 (`HookFlagged`).
  3. The agent tries `swapRoutine` over the cap (`OverRoutineCap`).
  For the demo, at least one rejection must be a mined, reverted tx (send with a fixed gas limit so it isn't caught by estimation).
- `status.ts`: prints the account, roles, pending held requests and recent governed swaps as JSON (used by the MCP server and the site).
- Unit tests with mocked viem clients only. No network in tests.

## Product surface (after the above works)
- MCP tool `governed_status` (read-only): the account, rules, pending held requests, last allowed/rejected actions with Etherscan links.
- The site gets a "Governed agent" section and explorer card: the rules in plain words, the live pending queue, and allowed/rejected tx links.
- Repo root `FEEDBACK.md` (Bloxchain builder feedback).
