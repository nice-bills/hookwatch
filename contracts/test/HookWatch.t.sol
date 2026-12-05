// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {IERC20Minimal} from "v4-core/src/interfaces/external/IERC20Minimal.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {Quoter} from "v4-periphery/src/lens/Quoter.sol";
import {IQuoter} from "v4-periphery/src/interfaces/IQuoter.sol";

import {IHookWatch} from "../src/interfaces/IHookWatch.sol";
import {HookWatch} from "../src/HookWatch.sol";

/// @notice End-to-end tests for the Hook Watch router against the real v4-periphery Quoter.
contract HookWatchTest is Test, Deployers {
    using PoolIdLibrary for PoolKey;

    uint160 constant FLAGS = uint160(Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG);
    uint128 constant AMT = 1e15;

    bytes32 constant SHORTFALL_SIG = keccak256("ShortfallRecorded(uint256,address,bytes32,uint256)");
    bytes32 constant GUARDED_SIG = keccak256("GuardedSwap(address,bytes32,address,uint256,uint256,bool)");

    Quoter quoter;
    HookWatch hookWatch;

    function setUp() public {
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        quoter = new Quoter(manager);
        hookWatch = new HookWatch(manager, IQuoter(address(quoter)));

        MockERC20(Currency.unwrap(currency0)).approve(address(hookWatch), type(uint256).max);
        MockERC20(Currency.unwrap(currency1)).approve(address(hookWatch), type(uint256).max);
    }

    // ------------------------------------------------------------------ helpers

    function _pool(address hook) internal returns (PoolKey memory k) {
        (k,) = initPoolAndAddLiquidity(currency0, currency1, IHooks(hook), 3000, SQRT_PRICE_1_1);
    }

    function _quote(PoolKey memory k, bool zeroForOne, uint128 amountIn) internal returns (uint256 q) {
        (q,) = quoter.quoteExactInputSingle(IQuoter.QuoteExactSingleParams(k, zeroForOne, amountIn, ""));
    }

    function _deployDisclosed(uint256 bps, uint160 salt) internal returns (address h) {
        h = address(FLAGS | (salt << 100));
        deployCodeTo("TakeHooks.sol:DisclosedFeeHook", abi.encode(manager, bps), h);
    }

    function _deployDodging(uint256 bps, uint160 salt) internal returns (address h) {
        h = address(FLAGS | (salt << 100));
        deployCodeTo("TakeHooks.sol:QuoteDodgingHook", abi.encode(manager, bps, address(quoter)), h);
    }

    // -------------------------------------------------------------------- swaps

    function test_noHookPool_isClean() public {
        PoolKey memory k = _pool(address(0));
        uint256 q = _quote(k, true, AMT);

        uint256 settled = hookWatch.guardedSwap(k, true, AMT, 0, IHookWatch.Mode.Report, "");

        assertEq(settled, q, "quote must equal settled for a plain pool");
        assertEq(hookWatch.proofCount(), 0);
        assertEq(hookWatch.hooksSeen().length, 0, "the zero address is not a hook");
    }

    function test_disclosedFeeHook_isClean() public {
        address h = _deployDisclosed(1800, 1);
        PoolKey memory k = _pool(h);
        uint256 q = _quote(k, true, AMT);

        uint256 settled = hookWatch.guardedSwap(k, true, AMT, 0, IHookWatch.Mode.Report, "");

        assertEq(settled, q, "honest fee is priced into the quote");
        assertGt(settled, 0);

        IHookWatch.HookRecord memory r = hookWatch.record(h);
        assertEq(r.cleanTrades, 1);
        assertEq(r.shortfalls, 0);
        assertEq(r.worstGapBps, 0);
        assertEq(r.lastShortfallBlock, 0);
        assertFalse(hookWatch.isFlagged(h), "honest hook is not flagged");
        assertEq(hookWatch.proofCount(), 0);

        address[] memory seen = hookWatch.hooksSeen();
        assertEq(seen.length, 1);
        assertEq(seen[0], h);
    }

    function test_quoteDodgingHook_report_recordsProofWithCorrectNumbers() public {
        address h = _deployDodging(1800, 2);
        PoolKey memory k = _pool(h);
        uint256 q = _quote(k, true, AMT);
        uint256 expectedSettled = q - (q * 1800 / 10_000);
        uint256 expectedGapBps = (q - expectedSettled) * 10_000 / q;

        vm.recordLogs();
        uint256 settled = hookWatch.guardedSwap(k, true, AMT, 0, IHookWatch.Mode.Report, "");
        Vm.Log[] memory logs = vm.getRecordedLogs();

        assertLt(settled, q, "dodging hook settles below the quote");
        assertEq(settled, expectedSettled, "settled is quote minus the skim");

        // record view
        IHookWatch.HookRecord memory r = hookWatch.record(h);
        assertEq(r.cleanTrades, 0);
        assertEq(r.shortfalls, 1);
        assertEq(r.worstGapBps, expectedGapBps);
        assertEq(r.lastShortfallBlock, uint64(block.number));
        assertTrue(hookWatch.isFlagged(h), "hook with a shortfall is flagged");

        // proof view
        assertEq(hookWatch.proofCount(), 1);
        IHookWatch.ShortfallProof memory p = hookWatch.proof(0);
        assertEq(p.hook, h);
        assertEq(PoolId.unwrap(p.poolId), PoolId.unwrap(k.toId()));
        assertEq(p.trader, address(this));
        assertTrue(p.zeroForOne);
        assertEq(p.amountIn, AMT);
        assertEq(p.quoted, q);
        assertEq(p.settled, settled);
        assertEq(p.blockNumber, uint64(block.number));

        // hooks seen
        address[] memory seen = hookWatch.hooksSeen();
        assertEq(seen.length, 1);
        assertEq(seen[0], h);

        // events
        bool sawShortfall;
        bool sawGuarded;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] == SHORTFALL_SIG) {
                sawShortfall = true;
                assertEq(uint256(logs[i].topics[1]), 0, "proof id");
                assertEq(address(uint160(uint256(logs[i].topics[2]))), h, "hook");
                assertEq(logs[i].topics[3], PoolId.unwrap(k.toId()), "pool id");
                assertEq(abi.decode(logs[i].data, (uint256)), expectedGapBps, "gap bps");
            }
            if (logs[i].topics[0] == GUARDED_SIG) {
                sawGuarded = true;
                (uint256 quoted, uint256 got, bool clean) = abi.decode(logs[i].data, (uint256, uint256, bool));
                assertEq(quoted, q);
                assertEq(got, settled);
                assertFalse(clean);
            }
        }
        assertTrue(sawShortfall, "ShortfallRecorded must be emitted");
        assertTrue(sawGuarded, "GuardedSwap must be emitted");
    }

    function test_quoteDodgingHook_protect_revertsAndLeavesNoRecord() public {
        address h = _deployDodging(1800, 3);
        PoolKey memory k = _pool(h);
        uint256 q = _quote(k, true, AMT);
        uint256 expectedSettled = q - (q * 1800 / 10_000);

        vm.expectRevert(abi.encodeWithSelector(IHookWatch.Shortfall.selector, h, q, expectedSettled));
        hookWatch.guardedSwap(k, true, AMT, 0, IHookWatch.Mode.Protect, "");

        assertEq(hookWatch.proofCount(), 0, "protect mode records nothing");
        IHookWatch.HookRecord memory r = hookWatch.record(h);
        assertEq(r.cleanTrades, 0);
        assertEq(r.shortfalls, 0);
        assertEq(r.worstGapBps, 0);
        _assertNoRecord(h);
    }

    function _assertNoRecord(address h) internal view {
        assertFalse(hookWatch.isFlagged(h));
        assertEq(hookWatch.hooksSeen().length, 0, "a reverted swap marks no hook");
    }

    // -------------------------------------------------------------------- minOut

    function test_minOut_enforcedAfterTheSwap() public {
        PoolKey memory k = _pool(address(0));
        uint256 q = _quote(k, true, AMT);

        vm.expectRevert(abi.encodeWithSelector(IHookWatch.MinOutNotMet.selector, q, q + 1));
        hookWatch.guardedSwap(k, true, AMT, q + 1, IHookWatch.Mode.Report, "");

        // The same swap passes with an attainable bound.
        uint256 settled = hookWatch.guardedSwap(k, true, AMT, q, IHookWatch.Mode.Report, "");
        assertEq(settled, q);
    }

    // --------------------------------------------------------- callback access

    function test_unlockCallback_onlyPoolManager() public {
        vm.expectRevert(HookWatch.NotPoolManager.selector);
        hookWatch.unlockCallback("");
    }

    // --------------------------------------------------------------- aggregate

    function test_twoHooks_bothTracked() public {
        address honest = _deployDisclosed(1800, 4);
        address bad = _deployDodging(1800, 5);
        PoolKey memory honestKey = _pool(honest);
        PoolKey memory badKey = _pool(bad);

        hookWatch.guardedSwap(honestKey, true, AMT, 0, IHookWatch.Mode.Report, "");
        hookWatch.guardedSwap(badKey, true, AMT, 0, IHookWatch.Mode.Report, "");

        assertEq(hookWatch.proofCount(), 1);
        assertEq(hookWatch.record(honest).cleanTrades, 1);
        assertEq(hookWatch.record(bad).shortfalls, 1);
        assertTrue(hookWatch.isFlagged(bad));
        assertFalse(hookWatch.isFlagged(honest));

        address[] memory seen = hookWatch.hooksSeen();
        assertEq(seen.length, 2);
        assertEq(seen[0], honest);
        assertEq(seen[1], bad);
    }

    // -------------------------------------------------------------------- fuzz

    function testFuzz_noHook_quoteMatchesSettled(uint128 amountIn) public {
        uint256 amt = bound(amountIn, 1e9, 1e15);
        PoolKey memory k = _pool(address(0));
        uint256 q = _quote(k, true, uint128(amt));
        vm.assume(q > 0);

        uint256 settled = hookWatch.guardedSwap(k, true, uint128(amt), 0, IHookWatch.Mode.Report, "");
        assertEq(settled, q, "plain pool must always settle at the quote");
    }

    function testFuzz_quoteDodging_alwaysShortfall(uint128 amountIn) public {
        uint256 amt = bound(amountIn, 1e9, 1e15);
        address h = _deployDodging(1800, 6);
        PoolKey memory k = _pool(h);
        uint256 q = _quote(k, true, uint128(amt));
        vm.assume(q * 1800 / 10_000 > 0);

        uint256 settled = hookWatch.guardedSwap(k, true, uint128(amt), 0, IHookWatch.Mode.Report, "");
        assertLt(settled, q, "dodging hook always settles short");

        assertEq(hookWatch.proofCount(), 1);
        IHookWatch.ShortfallProof memory p = hookWatch.proof(0);
        assertEq(p.quoted, q);
        assertEq(p.settled, settled);
        assertEq(p.amountIn, uint128(amt));
        assertTrue(hookWatch.isFlagged(h));
    }
}
