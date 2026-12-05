// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {DeployScript} from "../script/Deploy.s.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {IERC20Minimal} from "v4-core/src/interfaces/external/IERC20Minimal.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";

/// @notice Exercises the deploy script end to end on a fork of Sepolia:
/// every pool is live with liquidity, and the planted hook really skims a direct swap.
contract DeployTest is Test {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    uint160 internal constant EXPECTED_FLAGS = uint160(Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG);
    uint160 internal constant HOOK_MASK = uint160((1 << 14) - 1);
    uint160 internal constant SQRT_PRICE_1_1 = 79228162514264337593543950336;

    DeployScript internal script;
    DeployScript.Deployment internal d;
    IPoolManager internal manager;

    function setUp() public {
        string memory json = vm.readFile("config/sepolia.json");
        // Pinned block on a node that serves history (publicnode lags at head and refuses old blocks).
        vm.createSelectFork(vm.parseJsonString(json, ".forkRpc"), 12275130);
        script = new DeployScript();
        d = script.runForTest();
        manager = IPoolManager(d.config.poolManager);
    }

    function test_poolsInitializedWithLiquidity() public {
        _assertPool(d.noHook);
        _assertPool(d.disclosedFee);
        _assertPool(d.quoteDodging);

        assertEq(d.hookWatch.code.length > 0, true, "HookWatch deployed");
        assertGt(d.hwUSD.code.length, 0, "hwUSD deployed");
        assertGt(d.hwETH.code.length, 0, "hwETH deployed");

        assertEq(uint160(d.disclosedFeeHook) & HOOK_MASK, EXPECTED_FLAGS, "disclosed hook flags");
        assertEq(uint160(d.quoteDodgingHook) & HOOK_MASK, EXPECTED_FLAGS, "dodging hook flags");
        assertGt(d.disclosedFeeHook.code.length, 0, "disclosed hook deployed");
        assertGt(d.quoteDodgingHook.code.length, 0, "dodging hook deployed");
    }

    function test_plantedHookSkimsDirectSwap() public {
        DeployScript.PoolInfo memory p = d.quoteDodging;
        PoolSwapTest swapRouter = PoolSwapTest(d.config.poolSwapTest);
        address tokenOut = Currency.unwrap(p.key.currency1);

        uint128 amountIn = 1e15;
        uint256 hookBefore = IERC20Minimal(tokenOut).balanceOf(d.quoteDodgingHook);

        // The demo tokens belong to and are approved by the deploy script's account.
        vm.prank(d.deployer);
        IERC20Minimal(Currency.unwrap(p.key.currency0)).approve(address(swapRouter), type(uint256).max);

        vm.prank(d.deployer);
        BalanceDelta delta = swapRouter.swap(
            p.key,
            IPoolManager.SwapParams({
                zeroForOne: true,
                amountSpecified: -int256(uint256(amountIn)),
                sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );

        uint256 take = IERC20Minimal(tokenOut).balanceOf(d.quoteDodgingHook) - hookBefore;
        int128 outAmount = delta.amount1();

        assertGt(outAmount, 0, "trader received output");
        uint256 netOut = uint256(uint128(outAmount));
        uint256 gross = netOut + take;

        assertGt(take, 0, "planted hook skimmed tokens from the swap");
        assertApproxEqRel(take, gross * 1800 / 10_000, 1e16, "planted hook skims 18% of output");
    }

    function _assertPool(DeployScript.PoolInfo memory p) internal view {
        assertEq(PoolId.unwrap(p.id), PoolId.unwrap(p.key.toId()), "poolId matches key");
        assertLt(
            uint256(uint160(Currency.unwrap(p.key.currency0))),
            uint256(uint160(Currency.unwrap(p.key.currency1))),
            "currencies sorted"
        );

        (uint160 sqrtPriceX96,,,) = manager.getSlot0(p.id);
        assertEq(sqrtPriceX96, SQRT_PRICE_1_1, "pool initialised at 1:1");
        assertGt(manager.getLiquidity(p.id), 0, "pool has liquidity");
    }
}
