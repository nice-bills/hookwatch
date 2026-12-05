# Lane: forensics (TypeScript + viem + bun, in `forensics/`)
Goal: check trades that did NOT go through Hook Watch, on any chain, from the public record.
1. `bun forensics/src/replay.ts <txHash> --rpc <url> [--chain base|sepolia]`:
   - Fetch the receipt, find v4 PoolManager `Swap` events (signature `Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)`), look up the PoolKey (PoolManager `Initialize` event for that id) to get the hook address and its permission flags (low 14 bits of the address; see `lib/v4-core/src/libraries/Hooks.sol`).
   - Work out amountIn / zeroForOne from the event, and "settled" from ERC20 Transfer logs (or native) to the trader in the receipt.
   - Re-quote at the pre-trade state: `eth_call` the chain's V4Quoter `quoteExactInputSingle` at blockTag = block-1. If any earlier tx in the same block also emitted a Swap for the same pool id, mark `poolStateUnchanged=false` (report, do not claim proof).
   - Output JSON: {txHash, chainId, block, poolId, hook, hookFlags, amountIn, zeroForOne, quoted, eventOut, settled, hookTakeFromEvent, gapVsQuote, gapBps, poolStateUnchanged, verdict: "clean"|"shortfall"|"unknown", notes}.
2. `bun forensics/src/scan.ts --chain base --blocks 5000`: scan recent Base v4 Swap events, keep pools whose hook has AFTER_SWAP_RETURNS_DELTA or BEFORE_SWAP_RETURNS_DELTA flags, run replay on a sample (rate-limit politely, cap requests), write `forensics/out/base-scan.json` and a summary (hooks checked, clean, shortfall, unknown).
Find the Base v4 PoolManager and V4Quoter addresses yourself from Uniswap's docs (https://developers.uniswap.org/llms.mdx/docs/protocols/v4/deployments) and put them in `forensics/src/chains.ts` with the source URL.
Public RPC (`https://mainnet.base.org`) may refuse old-block eth_call: then scan only the most recent blocks and say so in NOTES. Never use a paid RPC or API key.
Unit tests (`bun test`) for the decoding and math with fixture receipts.
Acceptance: `cd forensics && bun test` passes, and `bun src/scan.ts --chain base --blocks 2000` writes a real summary (even if all clean). Write `forensics/NOTES.md` with the real numbers found.
