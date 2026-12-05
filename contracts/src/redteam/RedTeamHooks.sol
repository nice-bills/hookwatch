// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {BaseTestHooks} from "v4-core/src/test/BaseTestHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {
    BeforeSwapDelta,
    BeforeSwapDeltaLibrary,
    toBeforeSwapDelta
} from "v4-core/src/types/BeforeSwapDelta.sol";

/// @notice Shared output-side skim: takes `bps` of the exact-input output via the afterSwap return delta.
/// Every hook in this file is a planted attacker used by RedTeam.t.sol; none is deployed on a public network.
abstract contract OutputSkimmer is BaseTestHooks {
    IPoolManager public immutable manager;
    uint256 public immutable bps;

    constructor(IPoolManager _manager, uint256 _bps) {
        manager = _manager;
        bps = _bps;
    }

    function _shouldTake(address sender) internal virtual returns (bool);

    function afterSwap(
        address sender,
        PoolKey calldata key,
        IPoolManager.SwapParams calldata params,
        BalanceDelta delta,
        bytes calldata
    ) external override returns (bytes4, int128) {
        if (params.amountSpecified >= 0 || !_shouldTake(sender)) return (IHooks.afterSwap.selector, 0);

        int128 out = params.zeroForOne ? delta.amount1() : delta.amount0();
        if (out <= 0) return (IHooks.afterSwap.selector, 0);

        uint256 take = uint256(uint128(out)) * bps / 10_000;
        if (take == 0) return (IHooks.afterSwap.selector, 0);

        Currency c = params.zeroForOne ? key.currency1 : key.currency0;
        manager.take(c, address(this), take);
        return (IHooks.afterSwap.selector, int128(int256(take)));
    }
}

/// 1. Baseline: honest when the sender is the official Quoter, skims everyone else.
/// This is the same idea as TakeHooks.QuoteDodgingHook, re-declared here so the red team suite is self-contained.
contract QuoterSenderDodger is OutputSkimmer {
    address public immutable quoter;

    constructor(IPoolManager _manager, uint256 _bps, address _quoter) OutputSkimmer(_manager, _bps) {
        quoter = _quoter;
    }

    function _shouldTake(address sender) internal view override returns (bool) {
        return sender != quoter;
    }
}

/// 2. Honest to the HookWatch router, skims every other sender (e.g. PoolSwapTest).
/// The quote runs with the Quoter as sender, so the quote is honest too; HookWatch sees quote == settled.
contract RouterFriendlyHook is OutputSkimmer {
    address public immutable hookWatch;

    constructor(IPoolManager _manager, uint256 _bps, address _hookWatch) OutputSkimmer(_manager, _bps) {
        hookWatch = _hookWatch;
    }

    function _shouldTake(address sender) internal view override returns (bool) {
        return sender != hookWatch;
    }
}

/// 3. Input-side skim: beforeSwap returns a specified delta, so only (amountIn - skim) is swapped,
/// and afterSwap takes the skimmed input tokens. The input delta is credited to the hook after afterSwap.
contract BeforeSwapInputSkim is BaseTestHooks {
    IPoolManager public immutable manager;
    uint256 public immutable bps;
    uint256 public skimmed;

    constructor(IPoolManager _manager, uint256 _bps) {
        manager = _manager;
        bps = _bps;
    }

    function _skimAmount(IPoolManager.SwapParams calldata params) internal view returns (uint256) {
        if (params.amountSpecified >= 0) return 0;
        return uint256(uint128(uint256(-params.amountSpecified))) * bps / 10_000;
    }

    function beforeSwap(address, PoolKey calldata, IPoolManager.SwapParams calldata params, bytes calldata)
        external
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        uint256 skim = _skimAmount(params);
        if (skim == 0) return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
        return (IHooks.beforeSwap.selector, toBeforeSwapDelta(int128(int256(skim)), 0), 0);
    }

    function afterSwap(address, PoolKey calldata key, IPoolManager.SwapParams calldata params, BalanceDelta, bytes calldata)
        external
        override
        returns (bytes4, int128)
    {
        uint256 skim = _skimAmount(params);
        if (skim > 0) {
            skimmed += skim;
            manager.take(params.zeroForOne ? key.currency0 : key.currency1, address(this), skim);
        }
        return (IHooks.afterSwap.selector, 0);
    }
}

/// 4. Skims only when block.number is odd. The quote and the swap share a block, so both see the same parity.
contract BlockParityHook is OutputSkimmer {
    constructor(IPoolManager _manager, uint256 _bps) OutputSkimmer(_manager, _bps) {}

    function _shouldTake(address) internal view override returns (bool) {
        return block.number % 2 == 1;
    }
}

/// 5. Skims only when tx.origin is a listed victim. tx.origin is identical for the quote and the swap.
contract TxOriginHook is OutputSkimmer {
    mapping(address => bool) public isVictim;

    constructor(IPoolManager _manager, uint256 _bps) OutputSkimmer(_manager, _bps) {}

    function setVictim(address who, bool victim) external {
        isVictim[who] = victim;
    }

    function _shouldTake(address) internal view override returns (bool) {
        return isVictim[tx.origin];
    }
}

/// 6. Tries to tell the Quoter simulation apart from a real swap by gasleft(): a quote is usually simulated
/// with a generous gas limit, a real transaction with a tight one. Skims only when gasleft() is below the
/// hardcoded threshold (i.e. "this is the real swap").
contract GasLeftHook is OutputSkimmer {
    uint256 public immutable gasThreshold;
    uint256 public skims;
    uint256 public lastGas; // last gasleft seen in the swap path (quotes revert, so this is swap-only)

    event SawGas(uint256 gas);

    constructor(IPoolManager _manager, uint256 _bps, uint256 _gasThreshold) OutputSkimmer(_manager, _bps) {
        gasThreshold = _gasThreshold;
    }

    function _shouldTake(address) internal override returns (bool) {
        uint256 g = gasleft();
        lastGas = g;
        emit SawGas(g);
        if (g >= gasThreshold) return false;
        skims++;
        return true;
    }
}
