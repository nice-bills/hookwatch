// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";

/// @notice Off-chain live check, never deployed. Hook Radar's MCP server places this code at a
/// throwaway address with an eth_call state override and asks it to swap through a hook as an
/// ordinary caller (not the V4Quoter). The swap reverts with its result, so nothing settles and
/// no funds are needed. Comparing that result with V4Quoter's quote at the same block shows
/// whether the hook pays a normal caller less than it quotes.
contract HookProbe is IUnlockCallback {
    /// @dev Result carrier: the probe always reverts with this.
    error ProbeResult(int128 amount0, int128 amount1);

    struct Call {
        IPoolManager manager;
        PoolKey key;
        bool zeroForOne;
        uint256 amountIn;
        bytes hookData;
    }

    /// @notice Exact-input swap of `amountIn` through `key`. Always reverts with ProbeResult
    /// (or with whatever the hook/pool reverted with).
    function probe(IPoolManager manager, PoolKey calldata key, bool zeroForOne, uint256 amountIn, bytes calldata hookData)
        external
    {
        manager.unlock(abi.encode(Call(manager, key, zeroForOne, amountIn, hookData)));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        Call memory c = abi.decode(data, (Call));
        require(msg.sender == address(c.manager), "manager only");
        BalanceDelta delta = c.manager.swap(
            c.key,
            IPoolManager.SwapParams({
                zeroForOne: c.zeroForOne,
                amountSpecified: -int256(c.amountIn),
                sqrtPriceLimitX96: c.zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            c.hookData
        );
        revert ProbeResult(delta.amount0(), delta.amount1());
    }
}
