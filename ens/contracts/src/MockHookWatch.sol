// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @title MockHookWatch
/// @notice Test-only stand-in for the Hook Watch router. Implements the read
///         surface the ENS keeper consumes (IHookWatch views) so the ENS lane
///         can be exercised on an anvil fork without deploying Uniswap v4.
///         Field order and types match IHookWatch exactly.
contract MockHookWatch {
    struct HookRecord {
        uint64 cleanTrades;
        uint64 shortfalls;
        uint256 worstGapBps;
        uint64 lastShortfallBlock;
    }

    struct ShortfallProof {
        address hook;
        bytes32 poolId;
        address trader;
        bool zeroForOne;
        uint128 amountIn;
        uint256 quoted;
        uint256 settled;
        uint64 blockNumber;
    }

    /// @dev Same signature as IHookWatch, so the keeper's log index works on the mock too.
    event ShortfallRecorded(uint256 indexed proofId, address indexed hook, bytes32 indexed poolId, uint256 gapBps);

    address[] private _hooksSeen;
    mapping(address => bool) private _seen;
    mapping(address => HookRecord) private _records;
    ShortfallProof[] private _proofs;

    function seed(address hook, uint64 cleanTrades, uint64 shortfalls, uint256 worstGapBps, uint64 lastShortfallBlock) external {
        if (!_seen[hook]) {
            _seen[hook] = true;
            _hooksSeen.push(hook);
        }
        _records[hook] = HookRecord({
            cleanTrades: cleanTrades,
            shortfalls: shortfalls,
            worstGapBps: worstGapBps,
            lastShortfallBlock: lastShortfallBlock
        });
    }

    function seedProof(
        address hook,
        bytes32 poolId,
        address trader,
        bool zeroForOne,
        uint128 amountIn,
        uint256 quoted,
        uint256 settled,
        uint64 blockNumber
    ) external returns (uint256 proofId) {
        proofId = _proofs.length;
        _proofs.push(
            ShortfallProof({
                hook: hook,
                poolId: poolId,
                trader: trader,
                zeroForOne: zeroForOne,
                amountIn: amountIn,
                quoted: quoted,
                settled: settled,
                blockNumber: blockNumber
            })
        );

        uint256 gapBps = quoted == 0 || settled >= quoted ? 0 : (quoted - settled) * 10_000 / quoted;
        emit ShortfallRecorded(proofId, hook, poolId, gapBps);
    }

    function hooksSeen() external view returns (address[] memory) {
        return _hooksSeen;
    }

    function record(address hook) external view returns (HookRecord memory) {
        return _records[hook];
    }

    function isFlagged(address hook) external view returns (bool) {
        return _records[hook].shortfalls > 0;
    }

    function proof(uint256 proofId) external view returns (ShortfallProof memory) {
        return _proofs[proofId];
    }

    function proofCount() external view returns (uint256) {
        return _proofs.length;
    }
}
