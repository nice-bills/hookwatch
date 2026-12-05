// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";

/// @title Hook Watch: a v4 swap router that proves, inside the same transaction, whether a hooked pool
/// paid what the official v4 Quoter promised at identical state.
/// FROZEN INTERFACE. Workers must not change it; ask the project manager.
interface IHookWatch {
    enum Mode {
        Report, // execute the swap even if it is short; record the shortfall on chain (canary agents)
        Protect // revert with Shortfall(...) if settled < quoted; nothing is recorded (normal agents)
    }

    struct HookRecord {
        uint64 cleanTrades; // guarded swaps where settled == quoted
        uint64 shortfalls; // guarded swaps where settled < quoted (Report mode only)
        uint256 worstGapBps; // largest (quoted - settled) * 10_000 / quoted seen
        uint64 lastShortfallBlock;
    }

    struct ShortfallProof {
        address hook;
        PoolId poolId;
        address trader; // msg.sender of guardedSwap
        bool zeroForOne;
        uint128 amountIn;
        uint256 quoted; // V4Quoter.quoteExactInputSingle output, same tx, before the swap
        uint256 settled; // output amount from the PoolManager BalanceDelta returned to this router
        uint64 blockNumber;
    }

    event GuardedSwap(
        address indexed hook, PoolId indexed poolId, address indexed trader, uint256 quoted, uint256 settled, bool clean
    );
    event ShortfallRecorded(uint256 indexed proofId, address indexed hook, PoolId indexed poolId, uint256 gapBps);

    error Shortfall(address hook, uint256 quoted, uint256 settled);
    error QuoteFailed(); // no verdict: the quote reverted for a reason other than a valid quote
    error ExactInputOnly();
    error MinOutNotMet(uint256 settled, uint256 minOut);

    /// Exact-input swap of `amountIn` through `key`. Steps, in order:
    /// 1. quote with the canonical V4Quoter (before PoolManager.unlock; a failed quote reverts QuoteFailed),
    /// 2. pull `amountIn` of the input token from msg.sender (ERC20 approve to this contract first),
    /// 3. swap through PoolManager.unlock; settled = output amount from the returned BalanceDelta,
    /// 4. compare: settled == quoted -> clean; settled < quoted -> Report: record, Protect: revert Shortfall,
    /// 5. enforce minOut, send output token to msg.sender.
    function guardedSwap(PoolKey calldata key, bool zeroForOne, uint128 amountIn, uint256 minOut, Mode mode, bytes calldata hookData)
        external
        returns (uint256 settled);

    function record(address hook) external view returns (HookRecord memory);
    function isFlagged(address hook) external view returns (bool); // shortfalls > 0
    function proof(uint256 proofId) external view returns (ShortfallProof memory);
    function proofCount() external view returns (uint256);
    function hooksSeen() external view returns (address[] memory); // every hook that had a guarded swap
}
