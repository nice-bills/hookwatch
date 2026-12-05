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
import {HookStatusResolver} from "../src/ens/HookStatusResolver.sol";
import {MockHookWatch} from "../../ens/contracts/src/MockHookWatch.sol";

/// @notice The wildcard resolver answers hook text records straight from HookWatch.
contract HookStatusResolverTest is Test, Deployers {
    uint160 constant FLAGS = uint160(Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG);
    uint128 constant AMT = 1e15;

    bytes4 constant TEXT = 0x59d1d43c;
    bytes4 constant ADDR = 0x3b3b57de;

    Quoter quoter;
    HookWatch hookWatch;
    HookStatusResolver resolver;

    function setUp() public {
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        quoter = new Quoter(manager);
        hookWatch = new HookWatch(manager, IQuoter(address(quoter)));
        resolver = new HookStatusResolver(IHookWatch(address(hookWatch)));

        MockERC20(Currency.unwrap(currency0)).approve(address(hookWatch), type(uint256).max);
        MockERC20(Currency.unwrap(currency1)).approve(address(hookWatch), type(uint256).max);
    }

    // ------------------------------------------------------------------ helpers

    function _pool(address hook) internal returns (PoolKey memory k) {
        (k,) = initPoolAndAddLiquidity(currency0, currency1, IHooks(hook), 3000, SQRT_PRICE_1_1);
    }

    function _deployDisclosed(uint256 bps, uint160 salt) internal returns (address h) {
        h = address(FLAGS | (salt << 100));
        deployCodeTo("TakeHooks.sol:DisclosedFeeHook", abi.encode(manager, bps), h);
    }

    function _deployDodging(uint256 bps, uint160 salt) internal returns (address h) {
        h = address(FLAGS | (salt << 100));
        deployCodeTo("TakeHooks.sol:QuoteDodgingHook", abi.encode(manager, bps, address(quoter)), h);
    }

    function _hex40(address hook) internal pure returns (string memory) {
        bytes memory out = new bytes(40);
        uint160 v = uint160(hook);
        for (uint256 i = 0; i < 40; i++) {
            uint8 nibble = uint8(v >> (4 * (39 - i))) & 0x0f;
            out[i] = nibble < 10 ? bytes1(0x30 + nibble) : bytes1(0x57 + nibble);
        }
        return string(out);
    }

    /// @dev DNS-encoded `<hook>.hooks.hookwatch.eth`.
    function _dnsName(address hook) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(40), _hex40(hook), uint8(5), "hooks", uint8(9), "hookwatch", uint8(3), "eth", uint8(0));
    }

    function _text(address hook, string memory key) internal view returns (string memory value) {
        bytes memory result = resolver.resolve(_dnsName(hook), abi.encodeWithSelector(TEXT, bytes32(0), key));
        value = abi.decode(result, (string));
    }

    function _rawText(bytes memory name, string memory key) internal view returns (bytes memory) {
        return resolver.resolve(name, abi.encodeWithSelector(TEXT, bytes32(0), key));
    }

    function _addr(address hook) internal view returns (address) {
        bytes memory result = resolver.resolve(_dnsName(hook), abi.encodeWithSelector(ADDR, bytes32(0)));
        return abi.decode(result, (address));
    }

    // ------------------------------------------------------------------ live hooks

    function test_cleanHook_resolvesLiveFromHookWatch() public {
        address hook = _deployDisclosed(1800, 1);
        PoolKey memory k = _pool(hook);
        hookWatch.guardedSwap(k, true, AMT, 0, IHookWatch.Mode.Report, "");

        assertEq(_text(hook, "hookwatch.status"), "clean");
        assertEq(_text(hook, "hookwatch.clean"), "1");
        assertEq(_text(hook, "hookwatch.shortfalls"), "0");
        assertEq(_text(hook, "hookwatch.worst-gap-bps"), "0");
        assertEq(_text(hook, "hookwatch.last-proof"), "", "no proof means empty, never 0");
        assertEq(_addr(hook), hook);
    }

    function test_flaggedHook_resolvesLiveFromHookWatch() public {
        address hook = _deployDodging(1800, 2);
        PoolKey memory k = _pool(hook);
        hookWatch.guardedSwap(k, true, AMT, 0, IHookWatch.Mode.Report, "");

        IHookWatch.HookRecord memory rec = hookWatch.record(hook);
        assertEq(rec.shortfalls, 1);

        assertEq(_text(hook, "hookwatch.status"), "flagged");
        assertEq(_text(hook, "hookwatch.clean"), "0");
        assertEq(_text(hook, "hookwatch.shortfalls"), "1");
        assertEq(_text(hook, "hookwatch.worst-gap-bps"), _u(rec.worstGapBps));
        // The first proof in this fresh router is id 0: a real proof id, not "no proof".
        assertEq(_text(hook, "hookwatch.last-proof"), "0");
        assertEq(_addr(hook), hook);
    }

    function test_deeperOrForeignNames_returnEmpty() public {
        address hook = _deployDodging(1800, 4);
        hookWatch.guardedSwap(_pool(hook), true, AMT, 0, IHookWatch.Mode.Report, "");
        // <hook>.<hook>.hooks.hookwatch.eth must not alias the hook's record.
        bytes memory deeper = abi.encodePacked(uint8(40), _hex40(hook), _dnsName(hook));
        assertEq(_rawText(deeper, "hookwatch.status").length, 0);
        // Same label under another parent.
        bytes memory foreign = abi.encodePacked(uint8(40), _hex40(hook), uint8(5), "other", uint8(3), "eth", uint8(0));
        assertEq(_rawText(foreign, "hookwatch.status").length, 0);
        assertEq(_text(hook, "hookwatch.status"), "flagged");
    }

    function test_multicall_answersEachCall() public {
        address hook = _deployDodging(1800, 3);
        hookWatch.guardedSwap(_pool(hook), true, AMT, 0, IHookWatch.Mode.Report, "");

        bytes[] memory calls = new bytes[](3);
        calls[0] = abi.encodeWithSelector(TEXT, bytes32(0), "hookwatch.status");
        calls[1] = abi.encodeWithSelector(ADDR, bytes32(0));
        calls[2] = abi.encodeWithSelector(bytes4(0x12345678));
        bytes memory out = resolver.resolve(_dnsName(hook), abi.encodeWithSelector(bytes4(0xac9650d8), calls));
        bytes[] memory results = abi.decode(out, (bytes[]));

        assertEq(results.length, 3);
        assertEq(abi.decode(results[0], (string)), "flagged");
        assertEq(abi.decode(results[1], (address)), hook);
        assertEq(results[2].length, 0);
    }

    function test_agentContext_carriesLiveValues() public {
        address hook = _deployDodging(1800, 3);
        PoolKey memory k = _pool(hook);
        hookWatch.guardedSwap(k, true, AMT, 0, IHookWatch.Mode.Report, "");

        string memory context = _text(hook, "agent-context");
        assertTrue(bytes(context).length > 0);
        assertTrue(_contains(context, "flagged"));
        assertTrue(_contains(context, "shortfalls: 1"));
        assertTrue(_contains(context, "Protect mode"));
    }

    function test_unknownAddress_resolvesZeroRecordInsteadOfReverting() public {
        address hook = address(0x00000000000000000000000000000000000000dd);
        assertEq(_text(hook, "hookwatch.status"), "unknown", "never seen = not vouched for");
        assertEq(_text(hook, "hookwatch.clean"), "0");
        assertEq(_text(hook, "hookwatch.shortfalls"), "0");
        assertEq(_text(hook, "hookwatch.worst-gap-bps"), "0");
        assertEq(_text(hook, "hookwatch.last-proof"), "");
        assertEq(_addr(hook), hook);
    }

    // ------------------------------------------------------------------ bad labels

    function test_badLabels_returnEmpty() public {
        assertEq(_rawText(abi.encodePacked(uint8(7), "notahook", uint8(5), "hooks", uint8(9), "hookwatch", uint8(3), "eth", uint8(0)), "hookwatch.status").length, 0);
        assertEq(_rawText(abi.encodePacked(uint8(6), "0x1234", uint8(5), "hooks", uint8(9), "hookwatch", uint8(3), "eth", uint8(0)), "hookwatch.status").length, 0);
        // Correct length, non-hex character.
        assertEq(_rawText(abi.encodePacked(uint8(40), "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", uint8(5), "hooks", uint8(0)), "hookwatch.status").length, 0);
        // Empty name.
        assertEq(_rawText(abi.encodePacked(uint8(0)), "hookwatch.status").length, 0);
        // Unknown selector.
        assertEq(resolver.resolve(_dnsName(address(0xaa)), abi.encodeWithSelector(0xdeadbeef, bytes32(0))).length, 0);
    }

    function test_uppercaseHexLabel_isAccepted() public {
        address hook = address(0x00000000000000000000000000000000000000AB);
        string memory label = _hex40(hook);
        bytes memory upper = bytes(label);
        for (uint256 i = 0; i < upper.length; i++) {
            if (upper[i] >= "a" && upper[i] <= "f") upper[i] = bytes1(uint8(upper[i]) - 32);
        }
        bytes memory name = abi.encodePacked(uint8(40), upper, uint8(5), "hooks", uint8(9), "hookwatch", uint8(3), "eth", uint8(0));
        assertEq(abi.decode(_rawText(name, "hookwatch.status"), (string)), "unknown");
    }

    function test_supportsInterface() public view {
        assertTrue(resolver.supportsInterface(0x01ffc9a7));
        assertTrue(resolver.supportsInterface(0x9061b923));
        assertFalse(resolver.supportsInterface(0xffffffff));
    }

    // ------------------------------------------------------------------ last-proof edges

    function test_lastProof_zeroWhenThereAreNoProofs() public view {
        assertEq(_text(address(0xaa), "hookwatch.last-proof"), "");
    }

    function test_lastProof_skipsLaterProofsForOtherHooks() public {
        MockHookWatch mock = new MockHookWatch();
        HookStatusResolver r = new HookStatusResolver(IHookWatch(address(mock)));
        address hook = address(0x1111);
        address other = address(0x2222);

        mock.seedProof(hook, bytes32(0), address(this), true, 1, 100, 90, 1); // id 0
        mock.seedProof(other, bytes32(0), address(this), true, 1, 100, 90, 1); // id 1
        mock.seedProof(hook, bytes32(0), address(this), true, 1, 100, 90, 1); // id 2
        mock.seedProof(other, bytes32(0), address(this), true, 1, 100, 90, 1); // id 3

        bytes memory name = _dnsName(hook);
        string memory last = abi.decode(r.resolve(name, abi.encodeWithSelector(TEXT, bytes32(0), "hookwatch.last-proof")), (string));
        assertEq(last, "2");
    }

    function test_lastProof_isEmptyWhenLatestIsOlderThanScanWindow() public {
        MockHookWatch mock = new MockHookWatch();
        HookStatusResolver r = new HookStatusResolver(IHookWatch(address(mock)));
        address hook = address(0x1111);
        address other = address(0x2222);

        mock.seedProof(hook, bytes32(0), address(this), true, 1, 100, 90, 1); // id 0, target
        uint256 window = r.MAX_PROOF_SCAN();
        for (uint256 i = 0; i < window; i++) {
            mock.seedProof(other, bytes32(0), address(this), true, 1, 100, 90, 1);
        }

        bytes memory name = _dnsName(hook);
        bytes memory result = r.resolve(name, abi.encodeWithSelector(TEXT, bytes32(0), "hookwatch.last-proof"));
        assertEq(abi.decode(result, (string)), "", "outside the bounded window means no answer");
    }

    // ------------------------------------------------------------------ formatting

    function _u(uint256 value) internal pure returns (string memory) {
        return _toString(value);
    }

    function _toString(uint256 value) internal pure returns (string memory) {
        if (value == 0) return "0";
        uint256 temp = value;
        uint256 digits;
        while (temp != 0) {
            digits++;
            temp /= 10;
        }
        bytes memory out = new bytes(digits);
        while (value != 0) {
            digits--;
            out[digits] = bytes1(uint8(0x30 + (value % 10)));
            value /= 10;
        }
        return string(out);
    }

    function _contains(string memory haystack, string memory needle) internal pure returns (bool) {
        bytes memory h = bytes(haystack);
        bytes memory n = bytes(needle);
        if (n.length > h.length) return false;
        for (uint256 i = 0; i <= h.length - n.length; i++) {
            bool match_ = true;
            for (uint256 j = 0; j < n.length; j++) {
                if (h[i + j] != n[j]) {
                    match_ = false;
                    break;
                }
            }
            if (match_) return true;
        }
        return false;
    }
}
