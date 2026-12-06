// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IHookWatch} from "../src/interfaces/IHookWatch.sol";
import {HookRadarPolicy} from "../src/governed/HookRadarPolicy.sol";

/// @title Hook Radar policy deployment
/// @notice Deploys the policy the governed agent's Bloxchain account calls. The router is the Sepolia
/// Hook Watch deployment and the routine cap is 1e18 (one whole input token, 18 decimals).
/// @dev The orchestrator broadcasts this script; running it without `--broadcast` is a dry run.
contract DeployHookRadarPolicyScript is Script {
    address internal constant HOOK_WATCH_ROUTER = 0x4d8Cec2Cb392CcE18bb3322461e7F42102F7b732;
    uint128 internal constant ROUTINE_CAP = 1e18;

    /// @notice Broadcast entry point. Sender comes from `--private-key` / `--sender`.
    function run() external returns (address policy) {
        vm.startBroadcast();
        policy = address(new HookRadarPolicy(IHookWatch(HOOK_WATCH_ROUTER), ROUTINE_CAP));
        vm.stopBroadcast();

        console2.log("HookRadarPolicy", policy);
        console2.log("router", HOOK_WATCH_ROUTER);
        console2.log("routineCap", ROUTINE_CAP);
    }
}
