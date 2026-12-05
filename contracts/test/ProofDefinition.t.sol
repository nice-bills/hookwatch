// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {IERC20Minimal} from "v4-core/src/interfaces/external/IERC20Minimal.sol";
import {Quoter} from "v4-periphery/src/lens/Quoter.sol";
import {IQuoter} from "v4-periphery/src/interfaces/IQuoter.sol";
import {DisclosedFeeHook, QuoteDodgingHook} from "../src/TakeHooks.sol";

/// Settles what Hook Watch can prove. Three numbers per swap, all at identical state:
///   quote   = official v4 Quoter output just before the swap
///   event   = output in the PoolManager Swap event (emitted before afterSwap)
///   settled = what the trader actually received
contract ProofDefinitionTest is Test, Deployers {
    Quoter quoter;
    uint160 constant FLAGS = uint160(Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG);
    bytes32 constant SWAP_SIG = keccak256("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)");

    function setUp() public {
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        quoter = new Quoter(manager);
    }

    function _pool(address hookAddr) internal returns (PoolKey memory k) {
        (k,) = initPoolAndAddLiquidity(currency0, currency1, IHooks(hookAddr), 3000, SQRT_PRICE_1_1);
    }

    function _measure(PoolKey memory k) internal returns (uint256 q, uint256 ev, uint256 settled) {
        uint128 amtIn = 1e15;
        (q,) = quoter.quoteExactInputSingle(IQuoter.QuoteExactSingleParams(k, true, amtIn, ""));
        uint256 before = IERC20Minimal(Currency.unwrap(currency1)).balanceOf(address(this));
        vm.recordLogs();
        swap(k, true, -int256(uint256(amtIn)), "");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] == SWAP_SIG) {
                (int128 a0, int128 a1,,,,) = abi.decode(logs[i].data, (int128, int128, uint160, uint128, int24, uint24));
                a0;
                ev = uint256(uint128(a1));
            }
        }
        settled = IERC20Minimal(Currency.unwrap(currency1)).balanceOf(address(this)) - before;
    }

    function test_honestFeeHook_quoteMatchesSettled_butEventGapExists() public {
        address h = address(FLAGS | (uint160(1) << 100));
        deployCodeTo("TakeHooks.sol:DisclosedFeeHook", abi.encode(manager, 1800), h);
        (uint256 q, uint256 ev, uint256 s) = _measure(_pool(h));
        emit log_named_uint("honest quote", q);
        emit log_named_uint("honest event", ev);
        emit log_named_uint("honest settled", s);
        assertEq(q, s, "honest hook: quote must equal settled");
        assertGt(ev, s, "event-minus-settled flags even honest fees");
    }

    function test_quoteDodgingHook_settledBelowQuote() public {
        address h = address(FLAGS | (uint160(2) << 100));
        deployCodeTo("TakeHooks.sol:QuoteDodgingHook", abi.encode(manager, 1800, address(quoter)), h);
        (uint256 q, uint256 ev, uint256 s) = _measure(_pool(h));
        emit log_named_uint("dodger quote", q);
        emit log_named_uint("dodger event", ev);
        emit log_named_uint("dodger settled", s);
        assertGt(q, s, "bad hook: settled must be below the quote");
        assertEq(q, ev, "quote shows the clean pool output");
        assertApproxEqRel(s, q * 8200 / 10000, 1e14, "18% taken");
    }
}
