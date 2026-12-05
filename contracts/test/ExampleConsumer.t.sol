// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {Quoter} from "v4-periphery/src/lens/Quoter.sol";
import {IQuoter} from "v4-periphery/src/interfaces/IQuoter.sol";

import {IHookWatch} from "../src/interfaces/IHookWatch.sol";
import {HookWatch} from "../src/HookWatch.sol";
import {FlagCheckedRouter, GuardedConsumer, ProtectRouter} from "../src/examples/GuardedHookConsumer.sol";

/// @notice The consumer examples against the real HookWatch, V4Quoter and TakeHooks.
contract ExampleConsumerTest is Test, Deployers {
    uint160 constant FLAGS = uint160(Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG);
    uint128 constant AMT = 1e15;
    uint128 constant SMALL = 1e12;

    Quoter quoter;
    HookWatch hookWatch;
    FlagCheckedRouter flagRouter;
    ProtectRouter protectRouter;

    function setUp() public {
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        quoter = new Quoter(manager);
        hookWatch = new HookWatch(manager, IQuoter(address(quoter)));
        flagRouter = new FlagCheckedRouter(IHookWatch(address(hookWatch)));
        protectRouter = new ProtectRouter(IHookWatch(address(hookWatch)));

        MockERC20(Currency.unwrap(currency0)).approve(address(hookWatch), type(uint256).max);
        MockERC20(Currency.unwrap(currency1)).approve(address(hookWatch), type(uint256).max);
        MockERC20(Currency.unwrap(currency0)).approve(address(flagRouter), type(uint256).max);
        MockERC20(Currency.unwrap(currency1)).approve(address(flagRouter), type(uint256).max);
        MockERC20(Currency.unwrap(currency0)).approve(address(protectRouter), type(uint256).max);
        MockERC20(Currency.unwrap(currency1)).approve(address(protectRouter), type(uint256).max);
    }

    // ------------------------------------------------------------------ helpers

    function _pool(address hook) internal returns (PoolKey memory k) {
        (k,) = initPoolAndAddLiquidity(currency0, currency1, IHooks(hook), 3000, SQRT_PRICE_1_1);
    }

    function _quote(PoolKey memory k, uint128 amountIn) internal returns (uint256 q) {
        (q,) = quoter.quoteExactInputSingle(IQuoter.QuoteExactSingleParams(k, true, amountIn, ""));
    }

    function _deployDisclosed(uint256 bps, uint160 salt) internal returns (address h) {
        h = address(FLAGS | (salt << 100));
        deployCodeTo("TakeHooks.sol:DisclosedFeeHook", abi.encode(manager, bps), h);
    }

    function _deployDodging(uint256 bps, uint160 salt) internal returns (address h) {
        h = address(FLAGS | (salt << 100));
        deployCodeTo("TakeHooks.sol:QuoteDodgingHook", abi.encode(manager, bps, address(quoter)), h);
    }

    function _flag(PoolKey memory k, address hook) internal {
        hookWatch.guardedSwap(k, true, SMALL, 0, IHookWatch.Mode.Report, "");
        assertTrue(hookWatch.isFlagged(hook), "setup: hook must be flagged");
    }

    // -------------------------------------------------------- flag-checked router

    function test_flagCheckedRouter_routesHonestHookAndForwardsOutput() public {
        address h = _deployDisclosed(1800, 11);
        PoolKey memory k = _pool(h);
        uint256 q = _quote(k, AMT);

        assertTrue(flagRouter.isRoutable(h), "unseen hook is routable");

        uint256 outputBefore = MockERC20(Currency.unwrap(currency1)).balanceOf(address(this));
        uint256 inputBefore = MockERC20(Currency.unwrap(currency0)).balanceOf(address(this));

        uint256 settled = flagRouter.route(k, true, AMT, 0);

        assertEq(settled, q, "honest hook settles at the quote");
        assertEq(
            MockERC20(Currency.unwrap(currency1)).balanceOf(address(this)) - outputBefore,
            q,
            "output forwarded to the caller"
        );
        assertEq(
            inputBefore - MockERC20(Currency.unwrap(currency0)).balanceOf(address(this)),
            AMT,
            "exact input pulled"
        );
        assertEq(
            MockERC20(Currency.unwrap(currency0)).allowance(address(flagRouter), address(hookWatch)),
            0,
            "consumer approved exactly amountIn"
        );
        assertEq(hookWatch.record(h).cleanTrades, 1);
        assertFalse(hookWatch.isFlagged(h));
    }

    function test_flagCheckedRouter_refusesFlaggedHookBeforeSwapping() public {
        address h = _deployDodging(1800, 12);
        PoolKey memory k = _pool(h);
        _flag(k, h);

        assertFalse(flagRouter.isRoutable(h));

        uint256 inputBefore = MockERC20(Currency.unwrap(currency0)).balanceOf(address(this));
        vm.expectRevert(abi.encodeWithSelector(GuardedConsumer.HookFlagged.selector, h));
        flagRouter.route(k, true, AMT, 0);
        assertEq(
            MockERC20(Currency.unwrap(currency0)).balanceOf(address(this)),
            inputBefore,
            "a refused route moves no tokens"
        );
    }

    // ------------------------------------------------------------- protect router

    function test_protectRouter_honestHook_isClean() public {
        address h = _deployDisclosed(1800, 13);
        PoolKey memory k = _pool(h);
        uint256 q = _quote(k, AMT);

        uint256 settled = protectRouter.route(k, true, AMT, 0);

        assertEq(settled, q);
        assertEq(hookWatch.record(h).cleanTrades, 1);
        assertEq(hookWatch.proofCount(), 0, "nothing to record for a clean swap");
    }

    function test_protectRouter_refusesDodgingHookAndRecordsNothing() public {
        address h = _deployDodging(1800, 14);
        PoolKey memory k = _pool(h);

        _flag(k, h); // the canary's Report swap is proof 0

        uint256 q = _quote(k, AMT);
        uint256 expectedSettled = q - (q * 1800 / 10_000);

        uint256 inputBefore = MockERC20(Currency.unwrap(currency0)).balanceOf(address(this));
        uint256 outputBefore = MockERC20(Currency.unwrap(currency1)).balanceOf(address(this));

        vm.expectRevert(abi.encodeWithSelector(IHookWatch.Shortfall.selector, h, q, expectedSettled));
        protectRouter.route(k, true, AMT, 0);

        assertEq(hookWatch.proofCount(), 1, "protect mode records no new proof");
        assertEq(
            MockERC20(Currency.unwrap(currency0)).balanceOf(address(this)),
            inputBefore,
            "revert restores the input"
        );
        assertEq(
            MockERC20(Currency.unwrap(currency1)).balanceOf(address(this)),
            outputBefore,
            "revert leaves no output"
        );
        assertEq(hookWatch.record(h).shortfalls, 1, "record unchanged");
    }

    // ----------------------------------------------------------------- plain pool

    function test_noHookPool_routesThroughBothConsumers() public {
        PoolKey memory k = _pool(address(0));

        uint256 q1 = _quote(k, AMT);
        assertEq(flagRouter.route(k, true, AMT, 0), q1);

        uint256 q2 = _quote(k, AMT);
        assertEq(protectRouter.route(k, true, AMT, 0), q2);

        assertEq(hookWatch.hooksSeen().length, 0, "the zero address is not a hook");
        assertEq(hookWatch.proofCount(), 0);
    }
}
