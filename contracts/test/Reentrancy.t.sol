// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {Quoter} from "v4-periphery/src/lens/Quoter.sol";
import {IQuoter} from "v4-periphery/src/interfaces/IQuoter.sol";

import {IHookWatch} from "../src/interfaces/IHookWatch.sol";
import {HookWatch} from "../src/HookWatch.sol";

/// @notice An input token that runs attacker code inside transferFrom (review finding H1).
contract HostileToken is MockERC20 {
    enum Attack {
        None,
        MovePool,
        Reenter
    }

    Attack public attack;
    bytes public innerRevert;
    PoolKey internal key;
    bool internal zeroForOne;
    PoolSwapTest internal router;
    HookWatch internal hookWatch;

    constructor() MockERC20("Hostile", "HOST", 18) {}

    function arm(Attack a, PoolKey memory k, bool z, PoolSwapTest r, HookWatch hw) external {
        attack = a;
        key = k;
        zeroForOne = z;
        router = r;
        hookWatch = hw;
    }

    function approveFor(address token, address spender) external {
        MockERC20(token).approve(spender, type(uint256).max);
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        bool ok = super.transferFrom(from, to, amount);
        Attack a = attack;
        attack = Attack.None;
        if (a == Attack.MovePool) {
            // Push the price against the outer swap, in the same pool.
            router.swap(
                key,
                IPoolManager.SwapParams({
                    zeroForOne: zeroForOne,
                    amountSpecified: -2e14, // small enough to stay inside the test liquidity range
                    sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
                }),
                PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
                ""
            );
        } else if (a == Attack.Reenter) {
            try hookWatch.guardedSwap(key, zeroForOne, 1e15, 0, IHookWatch.Mode.Report, "") {} catch (bytes memory r) {
                innerRevert = r;
            }
        }
        return ok;
    }
}

contract ReentrancyTest is Test, Deployers {
    uint160 constant FLAGS = uint160(Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG);

    Quoter quoter;
    HookWatch hookWatch;
    HostileToken hostile;
    PoolKey pk;
    bool zeroForOne;
    address hook;

    function setUp() public {
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        quoter = new Quoter(manager);
        hookWatch = new HookWatch(manager, IQuoter(address(quoter)));

        hostile = new HostileToken();
        hostile.mint(address(this), 1e30);
        hostile.approve(address(hookWatch), type(uint256).max);
        hostile.approve(address(modifyLiquidityRouter), type(uint256).max);

        // The attacker token also funds its own inner swap.
        address other = Currency.unwrap(currency1);
        hostile.mint(address(hostile), 1e30);
        MockERC20(other).transfer(address(hostile), 1e24);
        hostile.approveFor(address(hostile), address(swapRouter));
        hostile.approveFor(other, address(swapRouter));

        // An honest hook that discloses its 0.3% fee: it must never be flagged.
        hook = address(FLAGS | (uint160(7) << 100));
        deployCodeTo("TakeHooks.sol:DisclosedFeeHook", abi.encode(manager, 30), hook);

        (Currency c0, Currency c1) = address(hostile) < other
            ? (Currency.wrap(address(hostile)), Currency.wrap(other))
            : (Currency.wrap(other), Currency.wrap(address(hostile)));
        (pk,) = initPoolAndAddLiquidity(c0, c1, IHooks(hook), 3000, SQRT_PRICE_1_1);
        // Sell the hostile token so its transferFrom runs inside guardedSwap.
        zeroForOne = Currency.unwrap(c0) == address(hostile);
    }

    function test_hostileTokenCannotForgeShortfall() public {
        hostile.arm(HostileToken.Attack.MovePool, pk, zeroForOne, swapRouter, hookWatch);

        hookWatch.guardedSwap(pk, zeroForOne, 1e15, 0, IHookWatch.Mode.Report, "");

        assertEq(hookWatch.proofCount(), 0, "price moved before the quote, so the quote matches");
        assertFalse(hookWatch.isFlagged(hook), "honest hook stays clean");
        assertEq(hookWatch.record(hook).cleanTrades, 1);
    }

    function test_reenteringGuardedSwapReverts() public {
        hostile.arm(HostileToken.Attack.Reenter, pk, zeroForOne, swapRouter, hookWatch);

        hookWatch.guardedSwap(pk, zeroForOne, 1e15, 0, IHookWatch.Mode.Report, "");

        assertEq(hostile.innerRevert(), abi.encodeWithSelector(HookWatch.Reentrancy.selector), "inner call hit the lock");
        assertEq(hookWatch.record(hook).cleanTrades, 1, "only the outer swap counted");
    }
}
