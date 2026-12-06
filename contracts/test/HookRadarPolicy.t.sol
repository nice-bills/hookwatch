// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IHookWatch} from "../src/interfaces/IHookWatch.sol";
import {HookRadarPolicy} from "../src/governed/HookRadarPolicy.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {ERC20} from "solmate/src/tokens/ERC20.sol";
import {SafeTransferLib} from "solmate/src/utils/SafeTransferLib.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";

/// @notice Stand-in router with the same surface as Hook Watch. It records what the policy asked for and
/// pays a fixed amount out, so the policy's rules can be tested without a PoolManager.
contract MockHookWatch is IHookWatch {
    using SafeTransferLib for ERC20;

    mapping(address => HookRecord) private _records;
    mapping(address => bool) private _flagged;

    uint256 public amountOut = 2e18;

    PoolKey public lastKey;
    address public lastHook;
    bool public lastZeroForOne;
    uint128 public lastAmountIn;
    uint256 public lastMinOut;
    IHookWatch.Mode public lastMode;
    bytes public lastHookData;
    address public lastTrader;
    uint256 public swaps;

    function setRecord(address hook, uint64 cleanTrades, uint64 shortfalls) external {
        _records[hook] = HookRecord({
            cleanTrades: cleanTrades,
            shortfalls: shortfalls,
            worstGapBps: shortfalls == 0 ? 0 : 100,
            lastShortfallBlock: shortfalls == 0 ? 0 : uint64(block.number)
        });
    }

    function setFlagged(address hook, bool flagged_) external {
        _flagged[hook] = flagged_;
    }

    function setAmountOut(uint256 amountOut_) external {
        amountOut = amountOut_;
    }

    function guardedSwap(
        PoolKey calldata key,
        bool zeroForOne,
        uint128 amountIn,
        uint256 minOut,
        Mode mode,
        bytes calldata hookData
    ) external returns (uint256 settled) {
        lastKey = key;
        lastHook = address(key.hooks);
        lastZeroForOne = zeroForOne;
        lastAmountIn = amountIn;
        lastMinOut = minOut;
        lastMode = mode;
        lastHookData = hookData;
        lastTrader = msg.sender;
        swaps++;

        Currency input = zeroForOne ? key.currency0 : key.currency1;
        Currency output = zeroForOne ? key.currency1 : key.currency0;

        ERC20(Currency.unwrap(input)).safeTransferFrom(msg.sender, address(this), amountIn);

        settled = amountOut;
        if (settled < minOut) revert MinOutNotMet(settled, minOut);
        ERC20(Currency.unwrap(output)).safeTransfer(msg.sender, settled);
    }

    function record(address hook) external view returns (HookRecord memory) {
        return _records[hook];
    }

    function isFlagged(address hook) external view returns (bool) {
        return _flagged[hook];
    }

    function proof(uint256) external pure returns (ShortfallProof memory p) {
        return p;
    }

    function proofCount() external pure returns (uint256) {
        return 0;
    }

    function hooksSeen() external pure returns (address[] memory seen) {
        return seen;
    }
}

/// @notice Rule tests for the governed policy: cap, known-safe gate, flag gate, reviewed path, output
/// forwarded, nothing left behind.
contract HookRadarPolicyTest is Test {
    uint128 constant CAP = 1e18;
    uint256 constant ROUTER_LIQUIDITY = 1_000_000e18;

    MockERC20 token0;
    MockERC20 token1;
    MockHookWatch router;
    HookRadarPolicy policy;

    address user = address(0xA11CE);
    address hook = address(0xB0B);

    event GovernedSwap(
        address indexed account, address indexed hook, uint8 route, uint128 amountIn, uint256 settled
    );

    function setUp() public {
        token0 = new MockERC20("Hook Watch ETH", "hwETH", 18);
        token1 = new MockERC20("Hook Watch USD", "hwUSD", 18);
        router = new MockHookWatch();
        policy = new HookRadarPolicy(IHookWatch(address(router)), CAP);

        token0.mint(user, 100e18);
        token1.mint(address(router), ROUTER_LIQUIDITY);

        vm.prank(user);
        token0.approve(address(policy), type(uint256).max);
    }

    // --- helpers -------------------------------------------------------------------------------

    function _key(address hook_) internal view returns (PoolKey memory) {
        return PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: 3000,
            tickSpacing: 60,
            hooks: IHooks(hook_)
        });
    }

    function _cleanHook() internal {
        router.setRecord(hook, 1, 0);
    }

    // --- cap -----------------------------------------------------------------------------------

    function test_RoutineRevertsOverCap() public {
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(HookRadarPolicy.OverRoutineCap.selector, CAP + 1, CAP));
        policy.swapRoutine(_key(address(0)), true, CAP + 1, 0);
    }

    function test_RoutineAtCapIsAllowed() public {
        vm.prank(user);
        uint256 settled = policy.swapRoutine(_key(address(0)), true, CAP, 0);

        assertEq(settled, router.amountOut(), "settled");
        assertEq(router.lastAmountIn(), CAP, "exact cap must pass");
    }

    // --- known-safe ----------------------------------------------------------------------------

    function test_RoutineRevertsUnknownHook() public {
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(HookRadarPolicy.HookNotKnownSafe.selector, hook));
        policy.swapRoutine(_key(hook), true, 1e18, 0);
    }

    function test_RoutineRevertsHookWithNoCleanTrades() public {
        router.setRecord(hook, 0, 0);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(HookRadarPolicy.HookNotKnownSafe.selector, hook));
        policy.swapRoutine(_key(hook), true, 1e18, 0);
    }

    function test_RoutineRevertsFlaggedHook() public {
        router.setFlagged(hook, true);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(HookRadarPolicy.HookFlagged.selector, hook));
        policy.swapRoutine(_key(hook), true, 1e18, 0);
    }

    function test_RoutineAllowsCleanHook() public {
        _cleanHook();
        vm.prank(user);
        uint256 settled = policy.swapRoutine(_key(hook), true, 1e18, 0);

        assertEq(settled, router.amountOut(), "settled");
        assertEq(router.lastAmountIn(), 1e18, "amountIn");
    }

    function test_RoutineAllowsHooklessPool() public {
        vm.prank(user);
        policy.swapRoutine(_key(address(0)), true, 1e18, 0);

        assertEq(router.lastHook(), address(0), "hookless key forwarded");
    }

    // --- reviewed path -------------------------------------------------------------------------

    function test_ReviewedAllowsOverCap() public {
        vm.prank(user);
        uint256 settled = policy.swapReviewed(_key(address(0)), true, 3 * CAP, 0);

        assertEq(settled, router.amountOut(), "settled");
        assertEq(router.lastAmountIn(), 3 * CAP, "over cap through reviewed");
    }

    function test_ReviewedSkipsKnownSafeCheck() public {
        vm.prank(user);
        policy.swapReviewed(_key(hook), true, 5 * CAP, 0);

        assertEq(router.lastAmountIn(), 5 * CAP, "unknown hook allowed when reviewed");
    }

    function test_ReviewedStillRejectsFlaggedHook() public {
        router.setFlagged(hook, true);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(HookRadarPolicy.HookFlagged.selector, hook));
        policy.swapReviewed(_key(hook), true, 1e18, 0);
    }

    // --- routing details -----------------------------------------------------------------------

    function test_RoutesInProtectModeEveryTime() public {
        _cleanHook();

        vm.prank(user);
        policy.swapRoutine(_key(hook), true, 1e18, 0);
        assertEq(uint8(router.lastMode()), uint8(IHookWatch.Mode.Protect), "routine protect");
        assertEq(router.lastHookData(), "", "routine hookData");
        assertEq(router.lastTrader(), address(policy), "router sees policy");

        vm.prank(user);
        policy.swapReviewed(_key(address(0)), true, 2 * CAP, 0);
        assertEq(uint8(router.lastMode()), uint8(IHookWatch.Mode.Protect), "reviewed protect");
    }

    function test_MinOutIsForwarded() public {
        vm.expectRevert(abi.encodeWithSelector(IHookWatch.MinOutNotMet.selector, router.amountOut(), 5e18));
        vm.prank(user);
        policy.swapRoutine(_key(address(0)), true, 1e18, 5e18);
    }

    function test_InputIsPulledAndApprovedExactly() public {
        vm.prank(user);
        policy.swapRoutine(_key(address(0)), true, 1e18, 0);

        assertEq(token0.balanceOf(user), 99e18, "user input debited");
        assertEq(token0.balanceOf(address(router)), 1e18, "router holds the input");
        assertEq(token0.allowance(address(policy), address(router)), 0, "no standing allowance");
    }

    // --- output and custody --------------------------------------------------------------------

    function test_OutputReturnedToSender() public {
        vm.prank(user);
        uint256 settled = policy.swapRoutine(_key(address(0)), true, 1e18, 0);

        assertEq(token1.balanceOf(user), settled, "user receives all output");
    }

    function test_NothingLeftInPolicy() public {
        _cleanHook();

        vm.startPrank(user);
        policy.swapRoutine(_key(hook), true, 1e18, 0);
        policy.swapReviewed(_key(address(0)), true, 3 * CAP, 0);
        vm.stopPrank();

        assertEq(token0.balanceOf(address(policy)), 0, "no input stranded");
        assertEq(token1.balanceOf(address(policy)), 0, "no output stranded");
        assertEq(address(policy).balance, 0, "no native stranded");
    }

    // --- event ---------------------------------------------------------------------------------

    function test_EmitsRoutineEvent() public {
        _cleanHook();

        vm.expectEmit(true, true, true, true, address(policy));
        emit GovernedSwap(user, hook, 0, 1e18, router.amountOut());

        vm.prank(user);
        policy.swapRoutine(_key(hook), true, 1e18, 0);
    }

    function test_EmitsReviewedEvent() public {
        vm.expectEmit(true, true, true, true, address(policy));
        emit GovernedSwap(user, address(0), 1, 3 * CAP, router.amountOut());

        vm.prank(user);
        policy.swapReviewed(_key(address(0)), true, 3 * CAP, 0);
    }

    // --- reverse direction ---------------------------------------------------------------------

    function test_ZeroForOneFalseUsesCurrencyOneAsInput() public {
        token1.mint(user, 100e18);
        token0.mint(address(router), 2e18);
        vm.prank(user);
        token1.approve(address(policy), type(uint256).max);

        vm.prank(user);
        uint256 settled = policy.swapRoutine(_key(address(0)), false, 1e18, 0);

        assertEq(token1.balanceOf(user), 100e18 - 1e18, "currency1 in");
        assertEq(token0.balanceOf(user), 100e18 + settled, "currency0 out");
    }

    // --- constructor ---------------------------------------------------------------------------

    function test_RevertsOnZeroRouter() public {
        vm.expectRevert(HookRadarPolicy.ZeroRouter.selector);
        new HookRadarPolicy(IHookWatch(address(0)), CAP);
    }

    function test_StoresConfig() public view {
        assertEq(address(policy.router()), address(router), "router");
        assertEq(policy.routineCap(), CAP, "cap");
    }
}
