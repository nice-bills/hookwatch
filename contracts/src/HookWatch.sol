// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHookWatch} from "./interfaces/IHookWatch.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IQuoter} from "v4-periphery/src/interfaces/IQuoter.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";

/// SKELETON. Lane "contracts" implements it. Constructor signature is frozen.
contract HookWatch is IHookWatch {
    IPoolManager public immutable manager;
    IQuoter public immutable quoter;

    constructor(IPoolManager _manager, IQuoter _quoter) {
        manager = _manager;
        quoter = _quoter;
    }

    function guardedSwap(PoolKey calldata, bool, uint128, uint256, Mode, bytes calldata) external pure returns (uint256) {
        revert("TODO");
    }
    function record(address) external pure returns (HookRecord memory r) { return r; }
    function isFlagged(address) external pure returns (bool) { return false; }
    function proof(uint256) external pure returns (ShortfallProof memory p) { return p; }
    function proofCount() external pure returns (uint256) { return 0; }
    function hooksSeen() external pure returns (address[] memory a) { return a; }
}
