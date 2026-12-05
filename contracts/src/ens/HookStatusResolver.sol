// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHookWatch} from "../interfaces/IHookWatch.sol";

interface IExtendedResolver {
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory);
}

/// @title Hook Status Resolver
/// @notice ENSIP-10 wildcard resolver for `<hook>.hooks.hookwatch.eth`. It answers every
///         `hookwatch.*` text record directly from `IHookWatch` on chain, so hook names are
///         always current and no keeper has to copy records into ENS.
/// @dev The first DNS label of `name` is the 40-character lowercase hex hook address. The
///      resolver holds no records, has no owner and never writes storage. It is meant to be
///      set as the resolver of the `hooks` registry entry (to catch unregistered hooks) and
///      of each already-registered hook subname (which otherwise shadows the parent).
contract HookStatusResolver is IExtendedResolver {
    /// @notice Hook Watch router this resolver reads.
    IHookWatch public immutable hookWatch;

    /// @notice How many of the newest global proofs `last-proof` may scan.
    /// @dev Proof ids start at 0 and are global (not per hook), so the latest proof for a
    ///      hook is found by walking backwards from `proofCount() - 1`. A hook whose latest
    ///      proof is older than this window reports an empty `last-proof` (never a wrong id).
    ///      128 keeps the worst-case `eth_call` well under a block's gas limit while covering
    ///      every proof a demo or a recently active router has produced.
    uint256 public constant MAX_PROOF_SCAN = 128;

    bytes4 private constant TEXT_SELECTOR = 0x59d1d43c; // text(bytes32,string)
    bytes4 private constant ADDR_SELECTOR = 0x3b3b57de; // addr(bytes32)
    /// @dev DNS-encoded `hooks.hookwatch.eth`, the only parent this resolver answers under.
    bytes private constant PARENT = "\x05hooks\x09hookwatch\x03eth\x00";
    bytes4 private constant MULTICALL_SELECTOR = 0xac9650d8; // multicall(bytes[])

    bytes32 private constant STATUS_KEY = keccak256("hookwatch.status");
    bytes32 private constant CLEAN_KEY = keccak256("hookwatch.clean");
    bytes32 private constant SHORTFALLS_KEY = keccak256("hookwatch.shortfalls");
    bytes32 private constant WORST_GAP_KEY = keccak256("hookwatch.worst-gap-bps");
    bytes32 private constant LAST_PROOF_KEY = keccak256("hookwatch.last-proof");
    bytes32 private constant AGENT_CONTEXT_KEY = keccak256("agent-context");

    /// @dev The same guarantee the keeper's agent-context text uses.
    string private constant CLEAN_GUARANTEE =
        "clean = paid what the Quoter promised on trades through Hook Watch. A hook can treat other routers differently; route through Hook Watch in Protect mode to get the guarantee.";

    error HookWatchZeroAddress();

    constructor(IHookWatch _hookWatch) {
        if (address(_hookWatch) == address(0)) revert HookWatchZeroAddress();
        hookWatch = _hookWatch;
    }

    /// @inheritdoc IExtendedResolver
    /// @dev Returns empty bytes for a non-hook label and for any function other than the
    ///      `text` and `addr` profiles. `multicall(bytes[])` batches (used by the Universal
    ///      Resolver and the ENS app) are answered call by call.
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory) {
        (address hook, bool ok) = _hookFromName(name);
        if (!ok || data.length < 4) return "";

        if (bytes4(data[:4]) == MULTICALL_SELECTOR) {
            bytes[] memory calls = abi.decode(data[4:], (bytes[]));
            bytes[] memory results = new bytes[](calls.length);
            for (uint256 i = 0; i < calls.length; i++) {
                results[i] = _resolveOne(hook, calls[i]);
            }
            return abi.encode(results);
        }
        return _resolveOne(hook, data);
    }

    function _resolveOne(address hook, bytes memory data) private view returns (bytes memory) {
        if (data.length < 4) return "";
        bytes4 selector = bytes4(data);
        if (selector == ADDR_SELECTOR) {
            if (data.length != 36) return "";
            return abi.encode(hook);
        }
        if (selector == TEXT_SELECTOR) {
            if (data.length < 68) return "";
            // The node is implied by `name`; only the key matters.
            (, string memory key) = abi.decode(_args(data), (bytes32, string));
            return abi.encode(_text(hook, key));
        }
        return "";
    }

    /// @dev `data` without its 4-byte selector.
    function _args(bytes memory data) private pure returns (bytes memory out) {
        out = new bytes(data.length - 4);
        for (uint256 i = 0; i < out.length; i++) {
            out[i] = data[i + 4];
        }
    }

    /// @notice ERC-165: this resolver implements ENSIP-10 `IExtendedResolver`.
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == 0x01ffc9a7 // IERC165
            || interfaceId == 0x9061b923; // IExtendedResolver.resolve(bytes,bytes)
    }

    // ------------------------------------------------------------------ text records

    function _text(address hook, string memory key) private view returns (string memory) {
        bytes32 hash = keccak256(bytes(key));

        if (hash == STATUS_KEY) return _status(hook);
        if (hash == CLEAN_KEY) return _toString(hookWatch.record(hook).cleanTrades);
        if (hash == SHORTFALLS_KEY) {
            return _toString(hookWatch.record(hook).shortfalls);
        }
        if (hash == WORST_GAP_KEY) {
            return _toString(hookWatch.record(hook).worstGapBps);
        }
        if (hash == LAST_PROOF_KEY) {
            (uint256 proofId, bool found) = _lastProof(hook);
            return found ? _toString(proofId) : "";
        }
        if (hash == AGENT_CONTEXT_KEY) {
            return _agentContext(hook);
        }
        return "";
    }

    /// @dev "flagged" after any shortfall, "clean" only after at least one clean guarded swap,
    ///      otherwise "unknown": a hook Hook Watch has never seen is not vouched for.
    function _status(address hook) private view returns (string memory) {
        if (hookWatch.isFlagged(hook)) return "flagged";
        return hookWatch.record(hook).cleanTrades > 0 ? "clean" : "unknown";
    }

    /// @dev Newest proof id owned by `hook`, scanning at most MAX_PROOF_SCAN ids backwards.
    function _lastProof(address hook) private view returns (uint256 proofId, bool found) {
        uint256 count = hookWatch.proofCount();
        uint256 scan = count > MAX_PROOF_SCAN ? MAX_PROOF_SCAN : count;
        for (uint256 i = 0; i < scan; i++) {
            uint256 id = count - 1 - i;
            if (hookWatch.proof(id).hook == hook) return (id, true);
        }
        return (0, false);
    }

    function _agentContext(address hook) private view returns (string memory) {
        IHookWatch.HookRecord memory rec = hookWatch.record(hook);
        return string.concat(
            "Hook Watch record for ",
            _toHex(hook),
            " on Ethereum Sepolia (computed live from IHookWatch; no keeper).\n\n",
            "status: ",
            _status(hook),
            "\nclean trades: ",
            _toString(rec.cleanTrades),
            "\nshortfalls: ",
            _toString(rec.shortfalls),
            "\nworst gap: ",
            _toString(rec.worstGapBps),
            " bps\n\n",
            CLEAN_GUARANTEE,
            "\n\nAgents: read hookwatch.status (and the other hookwatch.* records on this name) before routing. ",
            "Refuse to swap through a hook whose hookwatch.status is \"flagged\"; \"unknown\" means no guarded trades yet."
        );
    }

    // ------------------------------------------------------------------ name parsing

    /// @dev Decode the first DNS label as a 40-character hex address. Labels are ASCII and
    ///      must be exactly 40 hex characters; anything else is not a hook name.
    function _hookFromName(bytes calldata name) private pure returns (address hook, bool ok) {
        // Exactly `<40 hex>.hooks.hookwatch.eth`: deeper names must not alias a hook record.
        if (name.length != 41 + PARENT.length) return (address(0), false);
        if (uint8(name[0]) != 40) return (address(0), false);
        if (keccak256(name[41:]) != keccak256(PARENT)) return (address(0), false);

        uint160 value;
        for (uint256 i = 0; i < 40; i++) {
            uint8 c = uint8(name[1 + i]);
            uint8 nibble;
            if (c >= 0x30 && c <= 0x39) {
                nibble = c - 0x30; // 0-9
            } else if (c >= 0x61 && c <= 0x66) {
                nibble = c - 0x57; // a-f
            } else if (c >= 0x41 && c <= 0x46) {
                nibble = c - 0x37; // A-F
            } else {
                return (address(0), false);
            }
            value = (value << 4) | nibble;
        }
        return (address(value), true);
    }

    // ------------------------------------------------------------------ formatting

    function _toHex(address value) private pure returns (string memory) {
        bytes memory out = new bytes(42);
        out[0] = "0";
        out[1] = "x";
        uint160 v = uint160(value);
        for (uint256 i = 0; i < 40; i++) {
            uint8 nibble = uint8(v >> (4 * (39 - i))) & 0x0f;
            out[2 + i] = bytes1(nibble < 10 ? bytes1(0x30 + nibble) : bytes1(0x57 + nibble));
        }
        return string(out);
    }

    function _toString(uint256 value) private pure returns (string memory) {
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
}
