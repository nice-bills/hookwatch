// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHookWatch} from "../interfaces/IHookWatch.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {ERC20} from "solmate/src/tokens/ERC20.sol";
import {SafeTransferLib} from "solmate/src/utils/SafeTransferLib.sol";

/// @title Hook Radar policy
/// @notice The only path through which the governed agent's Bloxchain account can trade. It holds no
/// funds of its own: input is pulled from the caller, approved to the router for exactly that amount,
/// and every unit of output goes straight back to the caller.
/// @dev Two entry points for two risk tiers. `swapRoutine` is the hot path the agent may sign with no
/// human in the loop, so it is capped and restricted to pools that are provably known-safe (no hook, or
/// a hook whose on-chain record has at least one clean swap and no shortfall). `swapReviewed` carries no
/// such limits because a human approves each one through Bloxchain's time delay. Both always route in
/// Protect mode, so a hook that pays less than the quote reverts the whole transaction.
contract HookRadarPolicy {
    using SafeTransferLib for ERC20;

    uint8 internal constant ROUTE_ROUTINE = 0;
    uint8 internal constant ROUTE_REVIEWED = 1;

    IHookWatch public immutable router;
    uint128 public immutable routineCap;

    error OverRoutineCap(uint128 amountIn, uint128 cap);
    error HookNotKnownSafe(address hook);
    error HookFlagged(address hook);
    error ZeroRouter();
    error NativeInputUnsupported();
    error TransferFailed();

    /// @param account the trader the swap was executed for
    /// @param hook the pool's hook, address(0) for a hookless pool
    /// @param route 0 for `swapRoutine`, 1 for `swapReviewed`
    event GovernedSwap(
        address indexed account, address indexed hook, uint8 route, uint128 amountIn, uint256 settled
    );

    constructor(IHookWatch _router, uint128 _routineCap) {
        if (address(_router) == address(0)) revert ZeroRouter();
        router = _router;
        routineCap = _routineCap;
    }

    /// @notice Agent path: a capped swap on a pool the router already vouches for.
    /// @dev Reverts unless `amountIn <= routineCap` and the pool is known-safe.
    function swapRoutine(PoolKey calldata key, bool zeroForOne, uint128 amountIn, uint256 minOut)
        external
        returns (uint256 settled)
    {
        address hook = address(key.hooks);
        _rejectFlagged(hook);
        if (amountIn > routineCap) revert OverRoutineCap(amountIn, routineCap);
        _requireKnownSafe(hook);

        settled = _governedSwap(key, zeroForOne, amountIn, minOut, ROUTE_ROUTINE);
    }

    /// @notice Human-approved path: no cap and no known-safe requirement, because the action was
    /// reviewed and held through Bloxchain's time delay. A flagged hook is still refused.
    function swapReviewed(PoolKey calldata key, bool zeroForOne, uint128 amountIn, uint256 minOut)
        external
        returns (uint256 settled)
    {
        _rejectFlagged(address(key.hooks));

        settled = _governedSwap(key, zeroForOne, amountIn, minOut, ROUTE_REVIEWED);
    }

    /// @dev Pull the exact input, approve exactly that amount, swap in Protect mode, forward all output,
    /// and leave nothing behind.
    function _governedSwap(PoolKey calldata key, bool zeroForOne, uint128 amountIn, uint256 minOut, uint8 route)
        private
        returns (uint256 settled)
    {
        Currency input = zeroForOne ? key.currency0 : key.currency1;
        Currency output = zeroForOne ? key.currency1 : key.currency0;

        if (input.isAddressZero()) revert NativeInputUnsupported();

        ERC20 inputToken = ERC20(Currency.unwrap(input));
        inputToken.safeTransferFrom(msg.sender, address(this), amountIn);
        inputToken.safeApprove(address(router), amountIn);

        uint256 balanceBefore = _balanceOf(output);

        settled = router.guardedSwap(key, zeroForOne, amountIn, minOut, IHookWatch.Mode.Protect, "");

        // Defensive: the router pulls exactly `amountIn`, but never leave a standing allowance.
        inputToken.safeApprove(address(router), 0);

        // Forward what actually arrived rather than trusting `settled`, so a fee-on-transfer output
        // token cannot strand a remainder in the policy.
        uint256 received = _balanceOf(output) - balanceBefore;
        if (received > 0) _send(output, msg.sender, received);

        emit GovernedSwap(msg.sender, address(key.hooks), route, amountIn, settled);
    }

    /// @dev No hook means no extra code between the trader and the pool, so the record cannot exist:
    /// that is the safe default. A hook must have been seen clean at least once and never short.
    function _requireKnownSafe(address hook) private view {
        if (hook == address(0)) return;

        IHookWatch.HookRecord memory r = router.record(hook);
        if (r.cleanTrades == 0 || r.shortfalls != 0) revert HookNotKnownSafe(hook);
    }

    function _rejectFlagged(address hook) private view {
        if (router.isFlagged(hook)) revert HookFlagged(hook);
    }

    function _balanceOf(Currency currency) private view returns (uint256) {
        return currency.isAddressZero() ? address(this).balance : ERC20(Currency.unwrap(currency)).balanceOf(address(this));
    }

    function _send(Currency currency, address to, uint256 amount) private {
        if (currency.isAddressZero()) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            ERC20(Currency.unwrap(currency)).safeTransfer(to, amount);
        }
    }

    /// @dev Native output is forwarded from the router to this contract before it reaches the trader.
    receive() external payable {}
}
