// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHookWatch} from "../interfaces/IHookWatch.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {ERC20} from "solmate/src/tokens/ERC20.sol";
import {SafeTransferLib} from "solmate/src/utils/SafeTransferLib.sol";

/// @title Hook Watch consumer examples
/// @notice Two ways for a contract (vault, aggregator, solver) to integrate Hook Watch:
/// check the public record before routing, or just route in Protect mode and let the
/// router refuse a shortfall atomically.
///
/// Both examples pull the exact input from the caller, approve the router for exactly
/// that amount, execute a Protect-mode guarded swap, and forward the output.
abstract contract GuardedConsumer {
    using SafeTransferLib for ERC20;

    IHookWatch public immutable watch;

    error HookFlagged(address hook);
    error NativeInputUnsupported();
    error TransferFailed();

    event Routed(address indexed trader, address indexed hook, uint256 settled);

    constructor(IHookWatch _watch) {
        require(address(_watch).code.length > 0, "GuardedConsumer: no HookWatch code");
        watch = _watch;
    }

    /// @dev Pull `amountIn` of the input token from the caller into this contract.
    function _pullInput(Currency input, uint128 amountIn) private {
        if (input.isAddressZero()) revert NativeInputUnsupported();
        ERC20(Currency.unwrap(input)).safeTransferFrom(msg.sender, address(this), amountIn);
    }

    /// @dev Approve only what the router will pull, then swap and forward the output.
    function _route(PoolKey calldata key, bool zeroForOne, uint128 amountIn, uint256 minOut)
        internal
        returns (uint256 settled)
    {
        Currency input = zeroForOne ? key.currency0 : key.currency1;
        Currency output = zeroForOne ? key.currency1 : key.currency0;

        _pullInput(input, amountIn);
        ERC20(Currency.unwrap(input)).safeApprove(address(watch), amountIn);

        // Protect: a shortfall reverts, so this contract can never settle below the quote.
        settled = watch.guardedSwap(key, zeroForOne, amountIn, minOut, IHookWatch.Mode.Protect, "");

        if (output.isAddressZero()) {
            (bool ok,) = msg.sender.call{value: settled}("");
            if (!ok) revert TransferFailed();
        } else {
            ERC20(Currency.unwrap(output)).safeTransfer(msg.sender, settled);
        }

        emit Routed(msg.sender, address(key.hooks), settled);
    }

    receive() external payable {}
}

/// @notice Checks the public record first, then routes in Protect mode.
/// @dev The pre-check saves gas and gives a clear error, but it is only a cache of the
/// on-chain record. Protect mode is what actually guarantees the quote.
contract FlagCheckedRouter is GuardedConsumer {
    constructor(IHookWatch _watch) GuardedConsumer(_watch) {}

    /// @notice True when Hook Watch has seen this hook and never recorded a shortfall.
    /// @dev A hook Hook Watch has never seen is *not* flagged, so it is routable here;
    /// the swap itself still happens in Protect mode.
    function isRoutable(address hook) external view returns (bool) {
        return !watch.isFlagged(hook);
    }

    function route(PoolKey calldata key, bool zeroForOne, uint128 amountIn, uint256 minOut)
        external
        returns (uint256 settled)
    {
        if (watch.isFlagged(address(key.hooks))) revert HookFlagged(address(key.hooks));
        return _route(key, zeroForOne, amountIn, minOut);
    }
}

/// @notice Skips the pre-check and routes every swap in Protect mode.
/// @dev Simplest safe integration: no status read, no gas overhead, and any hook that
/// pays less than its quote makes the whole transaction revert.
contract ProtectRouter is GuardedConsumer {
    constructor(IHookWatch _watch) GuardedConsumer(_watch) {}

    function route(PoolKey calldata key, bool zeroForOne, uint128 amountIn, uint256 minOut)
        external
        returns (uint256 settled)
    {
        return _route(key, zeroForOne, amountIn, minOut);
    }
}
