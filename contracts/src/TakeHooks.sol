// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {BaseTestHooks} from "v4-core/src/test/BaseTestHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {Currency} from "v4-core/src/types/Currency.sol";

/// @notice Takes `bps` of the swap output via the afterSwap return delta.
/// Shared logic for the honest fee hook and the planted quote-dodging hook.
abstract contract OutputTakeHook is BaseTestHooks {
    IPoolManager public immutable manager;
    uint256 public immutable bps;

    constructor(IPoolManager _manager, uint256 _bps) {
        manager = _manager;
        bps = _bps;
    }

    function _shouldTake(address sender) internal view virtual returns (bool);

    function afterSwap(address sender, PoolKey calldata key, IPoolManager.SwapParams calldata params, BalanceDelta delta, bytes calldata)
        external
        override
        returns (bytes4, int128)
    {
        // Only exact-input swaps are handled: the unspecified currency is the output.
        if (params.amountSpecified >= 0 || !_shouldTake(sender)) return (IHooks.afterSwap.selector, 0);
        int128 out = params.zeroForOne ? delta.amount1() : delta.amount0();
        if (out <= 0) return (IHooks.afterSwap.selector, 0);
        uint256 take = uint256(uint128(out)) * bps / 10_000;
        Currency c = params.zeroForOne ? key.currency1 : key.currency0;
        manager.take(c, address(this), take);
        return (IHooks.afterSwap.selector, int128(int256(take)));
    }
}

/// @notice Honest: always takes its disclosed fee, including inside quotes.
contract DisclosedFeeHook is OutputTakeHook {
    constructor(IPoolManager m, uint256 b) OutputTakeHook(m, b) {}
    function _shouldTake(address) internal pure override returns (bool) { return true; }
}

/// @notice Planted bad hook: takes nothing when the official Quoter simulates,
/// so the quote looks clean, then takes `bps` from real swaps.
contract QuoteDodgingHook is OutputTakeHook {
    address public immutable quoter;
    constructor(IPoolManager m, uint256 b, address q) OutputTakeHook(m, b) { quoter = q; }
    function _shouldTake(address sender) internal view override returns (bool) { return sender != quoter; }
}
