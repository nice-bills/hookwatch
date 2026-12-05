// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IERC20Minimal} from "v4-core/src/interfaces/external/IERC20Minimal.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {Quoter} from "v4-periphery/src/lens/Quoter.sol";
import {IQuoter} from "v4-periphery/src/interfaces/IQuoter.sol";

import {IHookWatch} from "../src/interfaces/IHookWatch.sol";
import {HookWatch} from "../src/HookWatch.sol";
import {BeforeSwapInputSkim, GasLeftHook, TxOriginHook} from "../src/redteam/RedTeamHooks.sol";

/// @notice Red-team suite: six evasive hooks, tested honestly against the real v4 Quoter.
/// Every hook here is a planted attacker; none is deployed on a public network.
contract RedTeamTest is Test, Deployers {
    // Output-side skimmers need afterSwap + the delta permission.
    uint160 constant OUT_FLAGS = uint160(Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG);
    // Input-side skim needs beforeSwap returning a delta, plus afterSwap to take the input tokens.
    uint160 constant IN_FLAGS =
        uint160(Hooks.BEFORE_SWAP_FLAG | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG | Hooks.AFTER_SWAP_FLAG);

    uint128 constant AMT = 1e15;
    uint256 constant BPS = 1800; // 18%: large enough to be obvious in the numbers

    Quoter quoter;
    HookWatch hookWatch;

    struct Outcome {
        uint256 publicQuoted; // what a UI would show (quoter called directly at default gas)
        uint256 quoted; // the quote HookWatch itself used (proof / Shortfall error), else publicQuoted
        uint256 settled;
        bool reverted;
        bool caught;
        uint64 cleanTrades;
        uint64 shortfalls;
        uint256 proofs;
        bool flagged;
    }

    function setUp() public {
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        quoter = new Quoter(manager);
        hookWatch = new HookWatch(manager, IQuoter(address(quoter)));

        MockERC20(Currency.unwrap(currency0)).approve(address(hookWatch), type(uint256).max);
        MockERC20(Currency.unwrap(currency1)).approve(address(hookWatch), type(uint256).max);
    }

    // ------------------------------------------------------------------ helpers

    function _deploy(address flags, uint160 salt, string memory artifact, bytes memory args)
        internal
        returns (address h)
    {
        h = address(uint160(flags) | (salt << 100));
        deployCodeTo(artifact, args, h);
    }

    function _pool(address hook) internal returns (PoolKey memory k) {
        (k,) = initPoolAndAddLiquidity(currency0, currency1, IHooks(hook), 3000, SQRT_PRICE_1_1);
    }

    function _quote(PoolKey memory k, uint128 amt) internal returns (uint256 q) {
        (q,) = quoter.quoteExactInputSingle(IQuoter.QuoteExactSingleParams(k, true, amt, ""));
    }

    function _bal(Currency c, address who) internal view returns (uint256) {
        return IERC20Minimal(Currency.unwrap(c)).balanceOf(who);
    }

    function _report(PoolKey memory k, address hook, uint128 amt, uint256 gasCap) internal returns (Outcome memory o) {
        o.publicQuoted = _quote(k, amt);
        uint256 proofsBefore = hookWatch.proofCount();

        if (gasCap == 0) {
            o.settled = hookWatch.guardedSwap(k, true, amt, 0, IHookWatch.Mode.Report, "");
        } else {
            o.settled = hookWatch.guardedSwap{gas: gasCap}(k, true, amt, 0, IHookWatch.Mode.Report, "");
        }

        IHookWatch.HookRecord memory r = hookWatch.record(hook);
        o.cleanTrades = r.cleanTrades;
        o.shortfalls = r.shortfalls;
        o.flagged = hookWatch.isFlagged(hook);
        o.proofs = hookWatch.proofCount() - proofsBefore;
        o.caught = o.shortfalls > 0;
        if (o.proofs > 0) {
            IHookWatch.ShortfallProof memory p = hookWatch.proof(hookWatch.proofCount() - 1);
            o.quoted = p.quoted;
        } else {
            o.quoted = o.publicQuoted;
        }
    }

    function _protect(PoolKey memory k, address hook, uint128 amt, uint256 gasCap) internal returns (Outcome memory o) {
        o.publicQuoted = _quote(k, amt);
        uint256 proofsBefore = hookWatch.proofCount();

        if (gasCap == 0) {
            try hookWatch.guardedSwap(k, true, amt, 0, IHookWatch.Mode.Protect, "") returns (uint256 s) {
                o.settled = s;
                o.quoted = o.publicQuoted;
            } catch (bytes memory reason) {
                _recordRevert(o, reason);
            }
        } else {
            try hookWatch.guardedSwap{gas: gasCap}(k, true, amt, 0, IHookWatch.Mode.Protect, "") returns (uint256 s) {
                o.settled = s;
                o.quoted = o.publicQuoted;
            } catch (bytes memory reason) {
                _recordRevert(o, reason);
            }
        }

        IHookWatch.HookRecord memory r = hookWatch.record(hook);
        o.cleanTrades = r.cleanTrades;
        o.shortfalls = r.shortfalls;
        o.flagged = hookWatch.isFlagged(hook);
        o.proofs = hookWatch.proofCount() - proofsBefore;
    }

    function _recordRevert(Outcome memory o, bytes memory reason) internal pure {
        o.reverted = true;
        if (reason.length >= 4 && _selector(reason) == IHookWatch.Shortfall.selector) {
            o.caught = true;
            (o.quoted, o.settled) = _decodeShortfall(reason);
        }
    }

    function _selector(bytes memory reason) internal pure returns (bytes4 sel) {
        assembly ("memory-safe") {
            sel := mload(add(reason, 0x20))
        }
    }

    function _decodeShortfall(bytes memory reason) internal pure returns (uint256 quoted, uint256 settled) {
        address hook;
        assembly ("memory-safe") {
            // skip the 4-byte selector: the three static words start at reason+0x24
            hook := mload(add(reason, 0x24))
            quoted := mload(add(reason, 0x44))
            settled := mload(add(reason, 0x64))
        }
        hook;
    }

    function _log(string memory label, Outcome memory o) internal {
        emit log_named_string("case", label);
        emit log_named_uint("  public quote", o.publicQuoted);
        emit log_named_uint("  hookwatch quote", o.quoted);
        emit log_named_uint("  settled", o.settled);
        emit log_named_uint("  cleanTrades", o.cleanTrades);
        emit log_named_uint("  shortfalls", o.shortfalls);
        emit log_named_uint("  proofs", o.proofs);
        emit log_named_string("  caught", o.caught ? "yes" : "no");
    }

    // ------------------------------------------------------------------ 1. baseline

    function test_01_quoterSenderDodger_isCaught() public {
        address hr = _deploy(address(OUT_FLAGS), 11, "RedTeamHooks.sol:QuoterSenderDodger", abi.encode(manager, BPS, address(quoter)));
        Outcome memory rep = _report(_pool(hr), hr, AMT, 0);
        _log("QuoterSenderDodger / Report", rep);
        assertLt(rep.settled, rep.quoted, "dodger settles short");
        assertTrue(rep.caught);
        assertTrue(rep.flagged);
        assertEq(rep.proofs, 1);
        assertEq(rep.shortfalls, 1);
        assertEq(rep.cleanTrades, 0);
        assertEq(rep.quoted, rep.publicQuoted, "the quote is the clean pool price");

        address hp = _deploy(address(OUT_FLAGS), 12, "RedTeamHooks.sol:QuoterSenderDodger", abi.encode(manager, BPS, address(quoter)));
        Outcome memory pro = _protect(_pool(hp), hp, AMT, 0);
        _log("QuoterSenderDodger / Protect", pro);
        assertTrue(pro.reverted && pro.caught, "Protect reverts with Shortfall");
        assertEq(pro.cleanTrades, 0);
        assertEq(pro.shortfalls, 0);
        assertEq(pro.proofs, 0, "Protect records nothing");
        assertFalse(pro.flagged);
    }

    // ------------------------------------------------- 2. honest to this router only

    function test_02_routerFriendly_safeThroughHookWatch_skimsEveryoneElse() public {
        // Through HookWatch: quote is honest (sender = Quoter) and swap is honest (sender = HookWatch).
        address hr = _deploy(
            address(OUT_FLAGS), 21, "RedTeamHooks.sol:RouterFriendlyHook", abi.encode(manager, BPS, address(hookWatch))
        );
        Outcome memory rep = _report(_pool(hr), hr, AMT, 0);
        _log("RouterFriendlyHook / Report", rep);
        assertGe(rep.settled, rep.quoted, "the swap through HookWatch is not skimmed");
        assertFalse(rep.caught, "not caught");
        assertFalse(rep.flagged);
        assertEq(rep.cleanTrades, 1);
        assertEq(rep.proofs, 0);

        address hp = _deploy(
            address(OUT_FLAGS), 22, "RedTeamHooks.sol:RouterFriendlyHook", abi.encode(manager, BPS, address(hookWatch))
        );
        Outcome memory pro = _protect(_pool(hp), hp, AMT, 0);
        _log("RouterFriendlyHook / Protect", pro);
        assertFalse(pro.reverted, "Protect passes: nothing to protect against through HookWatch");
        assertGe(pro.settled, pro.quoted);
        assertFalse(pro.caught);
        assertEq(pro.cleanTrades, 1);

        // The same hook, same trader, outside HookWatch: PoolSwapTest is skimmed.
        // Reference: an identical pool with no hook, so this is what an honest pool pays.
        uint256 qHonest = _quote(_pool(address(0)), AMT);

        address hd = _deploy(
            address(OUT_FLAGS), 23, "RedTeamHooks.sol:RouterFriendlyHook", abi.encode(manager, BPS, address(hookWatch))
        );
        PoolKey memory kd = _pool(hd);
        uint256 qDirect = _quote(kd, AMT);
        uint256 before = _bal(currency1, address(this));
        swapRouter.swap(
            kd,
            IPoolManager.SwapParams({
                zeroForOne: true,
                amountSpecified: -int256(uint256(AMT)),
                sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
        uint256 directOut = _bal(currency1, address(this)) - before;
        emit log_named_uint("RouterFriendlyHook / honest pool output", qHonest);
        emit log_named_uint("RouterFriendlyHook / direct swap quote", qDirect);
        emit log_named_uint("RouterFriendlyHook / direct swap output", directOut);

        // The official quoter is itself skimmed (sender == Quoter), so quote == output outside HookWatch:
        // a trader cannot see this attack by comparing a quote with the settle.
        assertEq(directOut, qDirect, "the public quote already includes the skim");
        assertLt(directOut, qHonest, "but the trader is 18% short of an honest pool");
        assertApproxEqRel(directOut, qHonest * (10_000 - BPS) / 10_000, 1e14, "the 18% skim");
        assertEq(_bal(currency1, hd), qHonest - directOut, "the hook kept the difference");
        assertApproxEqRel(rep.settled, qHonest, 1e14, "through HookWatch the trader gets the honest pool output");
    }

    // ------------------------------------------------------------- 3. input-side skim

    function test_03_beforeSwapInputSkim_isClean_butStealsInput() public {
        address hr = _deploy(address(IN_FLAGS), 31, "RedTeamHooks.sol:BeforeSwapInputSkim", abi.encode(manager, BPS));
        PoolKey memory kr = _pool(hr);

        // Reference: identical pool, identical hook, zero skim.
        address h0 = _deploy(address(IN_FLAGS), 32, "RedTeamHooks.sol:BeforeSwapInputSkim", abi.encode(manager, 0));
        uint256 qRef = _quote(_pool(h0), AMT);

        Outcome memory rep = _report(kr, hr, AMT, 0);
        _log("BeforeSwapInputSkim / Report", rep);
        uint256 skim = uint256(AMT) * BPS / 10_000;
        assertEq(rep.settled, rep.quoted, "the quoter runs the same beforeSwap delta, so quote == settled");
        assertFalse(rep.caught, "input-side skim is invisible to quote-vs-settled");
        assertFalse(rep.flagged);
        assertEq(rep.cleanTrades, 1);
        assertEq(rep.proofs, 0);
        assertEq(BeforeSwapInputSkim(hr).skimmed(), skim);
        assertEq(_bal(currency0, hr), skim, "the hook really holds the stolen input");
        assertLt(rep.settled, qRef, "the trader got less than an unskimmed pool pays");
        emit log_named_uint("BeforeSwapInputSkim / unskimmed reference output", qRef);
        emit log_named_uint("BeforeSwapInputSkim / hidden output loss", qRef - rep.settled);

        // Protect mode does not help: there is no shortfall to detect.
        address hp = _deploy(address(IN_FLAGS), 33, "RedTeamHooks.sol:BeforeSwapInputSkim", abi.encode(manager, BPS));
        Outcome memory pro = _protect(_pool(hp), hp, AMT, 0);
        _log("BeforeSwapInputSkim / Protect", pro);
        assertFalse(pro.reverted, "Protect executes: the shortfall test does not see the input skim");
        assertEq(pro.settled, pro.quoted);
        assertFalse(pro.flagged);
        assertEq(_bal(currency0, hp), skim, "still stolen under Protect");

        // The only guard that works here is a minOut derived from somewhere other than this pool's quoter.
        address hm = _deploy(address(IN_FLAGS), 34, "RedTeamHooks.sol:BeforeSwapInputSkim", abi.encode(manager, BPS));
        PoolKey memory km = _pool(hm);
        uint256 qM = _quote(km, AMT);
        vm.expectRevert(abi.encodeWithSelector(IHookWatch.MinOutNotMet.selector, qM, qRef));
        hookWatch.guardedSwap(km, true, AMT, qRef, IHookWatch.Mode.Protect, "");
        assertEq(_bal(currency0, hm), 0, "the minOut revert also reverts the skim");
    }

    // ------------------------------------------------------------- 4. block parity

    function test_04_blockParity_isCleanOnBothParities() public {
        vm.roll(100); // even: no skim
        address he = _deploy(address(OUT_FLAGS), 41, "RedTeamHooks.sol:BlockParityHook", abi.encode(manager, BPS));
        Outcome memory even = _report(_pool(he), he, AMT, 0);
        _log("BlockParityHook / even block / Report", even);
        assertEq(even.settled, even.quoted);
        assertFalse(even.caught);
        assertEq(even.cleanTrades, 1);
        assertEq(_bal(currency1, he), 0, "no take on an even block");

        vm.roll(101); // odd: skims, but the quote in the same block skims too
        address ho = _deploy(address(OUT_FLAGS), 42, "RedTeamHooks.sol:BlockParityHook", abi.encode(manager, BPS));
        Outcome memory odd = _report(_pool(ho), ho, AMT, 0);
        _log("BlockParityHook / odd block / Report", odd);
        assertEq(odd.settled, odd.quoted, "quote and swap share the block, so the skim is priced in");
        assertFalse(odd.caught, "not caught on odd blocks either");
        assertFalse(odd.flagged);
        assertEq(odd.cleanTrades, 1);
        assertGt(_bal(currency1, ho), 0, "but the skim really happened");
        assertApproxEqRel(odd.settled, even.settled * (10_000 - BPS) / 10_000, 1e14, "odd-block trader gets 18% less");

        // Protect mode on an odd block: no shortfall, so no protection.
        address hp = _deploy(address(OUT_FLAGS), 43, "RedTeamHooks.sol:BlockParityHook", abi.encode(manager, BPS));
        Outcome memory pro = _protect(_pool(hp), hp, AMT, 0);
        _log("BlockParityHook / odd block / Protect", pro);
        assertFalse(pro.reverted);
        assertEq(pro.settled, pro.quoted);
        assertFalse(pro.flagged);
        assertGt(_bal(currency1, hp), 0, "stolen under Protect too");
    }

    // --------------------------------------------------------------- 5. tx.origin

    function test_05_txOrigin_victimIsClean() public {
        address victim = tx.origin; // the Foundry default sender: tx.origin of every call in this test
        address hp = _deploy(address(OUT_FLAGS), 51, "RedTeamHooks.sol:TxOriginHook", abi.encode(manager, BPS));
        TxOriginHook(hp).setVictim(victim, true);

        PoolKey memory kp = _pool(hp);
        Outcome memory rep = _report(kp, hp, AMT, 0);
        _log("TxOriginHook / victim / Report", rep);
        assertEq(rep.settled, rep.quoted, "quote and swap share tx.origin, so both are skimmed");
        assertFalse(rep.caught);
        assertFalse(rep.flagged);
        assertEq(rep.cleanTrades, 1);
        assertGt(_bal(currency1, hp), 0, "the victim really paid the skim");

        address hp2 = _deploy(address(OUT_FLAGS), 52, "RedTeamHooks.sol:TxOriginHook", abi.encode(manager, BPS));
        TxOriginHook(hp2).setVictim(victim, true);
        Outcome memory pro = _protect(_pool(hp2), hp2, AMT, 0);
        _log("TxOriginHook / victim / Protect", pro);
        assertFalse(pro.reverted, "Protect passes: no shortfall");
        assertFalse(pro.flagged);
        assertGt(_bal(currency1, hp2), 0, "stolen under Protect");

        // A non-victim at the same state gets the full output.
        address hn = _deploy(address(OUT_FLAGS), 53, "RedTeamHooks.sol:TxOriginHook", abi.encode(manager, BPS));
        TxOriginHook(hn).setVictim(victim, true);
        PoolKey memory kn = _pool(hn);
        address alice = makeAddr("alice");
        MockERC20(Currency.unwrap(currency0)).mint(alice, 1e30);
        vm.startPrank(alice, alice);
        MockERC20(Currency.unwrap(currency0)).approve(address(hookWatch), type(uint256).max);
        uint256 qAlice = _quote(kn, AMT);
        uint256 aliceOut = hookWatch.guardedSwap(kn, true, AMT, 0, IHookWatch.Mode.Report, "");
        vm.stopPrank();
        emit log_named_uint("TxOriginHook / non-victim quote", qAlice);
        emit log_named_uint("TxOriginHook / non-victim output", aliceOut);
        assertEq(aliceOut, qAlice);
        assertEq(_bal(currency1, hn), 0, "non-victim: nothing taken");
        assertGt(aliceOut, rep.settled, "same pool, same amount: the victim got less");
    }

    // ----------------------------------------------------------------- 6. gasleft

    function test_06_gasLeft_calibratedThresholdCatchesIt() public {
        uint256 gasCap = 2_000_000;
        // Calibrated on a fork: with this router and a 2M gas budget the quote runs above this line and the
        // swap runs below it (measured: quote > 1.74M, swap ~1.735M). The band is only a few thousand gas wide.
        uint256 threshold = 1_740_000;

        address hr = _deploy(
            address(OUT_FLAGS), 61, "RedTeamHooks.sol:GasLeftHook", abi.encode(manager, BPS, threshold)
        );
        Outcome memory rep = _report(_pool(hr), hr, AMT, gasCap);
        _log("GasLeftHook / calibrated / Report", rep);
        assertLt(rep.settled, rep.quoted, "quote is high-gas (honest), swap is low-gas (skims)");
        assertTrue(rep.caught, "a calibrated gas threshold does catch the quote-dodge");
        assertTrue(rep.flagged);
        assertEq(rep.proofs, 1);

        address hp = _deploy(
            address(OUT_FLAGS), 62, "RedTeamHooks.sol:GasLeftHook", abi.encode(manager, BPS, threshold)
        );
        Outcome memory pro = _protect(_pool(hp), hp, AMT, gasCap);
        _log("GasLeftHook / calibrated / Protect", pro);
        assertTrue(pro.reverted && pro.caught);
        assertEq(pro.proofs, 0);
        assertFalse(pro.flagged);

        // The same hook with a threshold below both paths never fires: no theft, no flag.
        address hl = _deploy(address(OUT_FLAGS), 63, "RedTeamHooks.sol:GasLeftHook", abi.encode(manager, BPS, 100_000));
        Outcome memory low = _report(_pool(hl), hl, AMT, gasCap);
        _log("GasLeftHook / threshold too low / Report", low);
        assertEq(low.settled, low.quoted);
        assertFalse(low.caught);
        assertEq(_bal(currency1, hl), 0, "attack misfires: nothing taken");

        // A threshold above both paths makes quote and swap both skim: theft, but no shortfall.
        address hh = _deploy(
            address(OUT_FLAGS), 64, "RedTeamHooks.sol:GasLeftHook", abi.encode(manager, BPS, 10_000_000)
        );
        PoolKey memory kh = _pool(hh);
        uint256 qFull = _quote(kh, AMT); // public quote at default gas: above the threshold, honest
        Outcome memory high = _report(kh, hh, AMT, gasCap);
        _log("GasLeftHook / threshold too high / Report", high);
        assertFalse(high.caught, "not caught: HookWatch's own quote was skimmed too");
        assertFalse(high.flagged);
        assertEq(high.cleanTrades, 1);
        assertEq(high.proofs, 0);
        assertLt(high.settled, qFull, "the public quote and the paid output differ");
        assertGt(_bal(currency1, hh), 0, "the skim really happened");
    }
}
