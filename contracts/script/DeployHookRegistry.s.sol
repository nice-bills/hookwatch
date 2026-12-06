// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {HookRegistry} from "../src/registry/HookRegistry.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";

/// @title Hook Registry deployment
/// @notice Deploys the permissionless Hook Registry against the Sepolia PoolManager already recorded
/// in `deployments/11155111.json`, lists the two deployed hooks with their existing pools, and writes
/// the new registry address back to that file under `hookRegistry`.
/// @dev Nothing is hard-coded: the PoolManager, hook addresses and pool keys all come from the
/// deployment record, and each pool is cross-checked against its recorded `poolId` before listing.
/// The orchestrator broadcasts this script; running it without `--broadcast` is a dry run.
contract DeployHookRegistryScript is Script {
    using PoolIdLibrary for PoolKey;

    uint256 internal constant SEPOLIA_CHAIN_ID = 11155111;
    string internal constant DEPLOYMENTS_PATH = "deployments/11155111.json";

    struct Listing {
        address hook;
        string name;
        string description;
        PoolKey[] pools;
    }

    /// @notice Broadcast entry point. Sender comes from `--private-key` / `--sender`.
    function run() external returns (address hookRegistry) {
        vm.startBroadcast();
        hookRegistry = _deploy(true);
        vm.stopBroadcast();
    }

    /// @notice Same logic without broadcasting or writing the record, for tests.
    function runForTest() external returns (address hookRegistry) {
        hookRegistry = _deploy(false);
    }

    function _deploy(bool writeRecord) internal returns (address hookRegistry) {
        require(block.chainid == SEPOLIA_CHAIN_ID, "DeployHookRegistry: Sepolia only");

        string memory json = vm.readFile(DEPLOYMENTS_PATH);
        IPoolManager manager = IPoolManager(vm.parseJsonAddress(json, ".uniswap.poolManager"));
        require(address(manager).code.length > 0, "DeployHookRegistry: no PoolManager at recorded address");

        hookRegistry = address(new HookRegistry(manager));
        HookRegistry registry = HookRegistry(hookRegistry);

        _list(
            registry,
            _listing(
                json,
                ".hooks.disclosedFeeHook.address",
                ".pools.disclosedFee",
                "Disclosed 0.30% fee",
                "Takes a 0.30% fee it discloses in the quote."
            )
        );
        _list(
            registry,
            _listing(
                json,
                ".hooks.quoteDodgingHook.address",
                ".pools.quoteDodging",
                "Planted quote-dodger",
                "Red-team hook: pays less than it quotes. Kept on purpose so Hook Radar has something to catch."
            )
        );

        if (writeRecord) {
            vm.writeJson(vm.toString(hookRegistry), DEPLOYMENTS_PATH, ".hookRegistry");
            console2.log("wrote .hookRegistry to", DEPLOYMENTS_PATH);
        }
        console2.log("HookRegistry", hookRegistry);
    }

    function _listing(
        string memory json,
        string memory hookPath,
        string memory poolPath,
        string memory name,
        string memory description
    ) internal view returns (Listing memory listing) {
        listing.hook = vm.parseJsonAddress(json, hookPath);
        require(listing.hook.code.length > 0, "DeployHookRegistry: no hook code at recorded address");
        listing.name = name;
        listing.description = description;
        listing.pools = new PoolKey[](1);
        listing.pools[0] = _pool(json, poolPath, listing.hook);
    }

    function _pool(string memory json, string memory base, address hook) internal view returns (PoolKey memory key) {
        key = PoolKey({
            currency0: Currency.wrap(vm.parseJsonAddress(json, string.concat(base, ".currency0"))),
            currency1: Currency.wrap(vm.parseJsonAddress(json, string.concat(base, ".currency1"))),
            fee: uint24(vm.parseJsonUint(json, string.concat(base, ".fee"))),
            tickSpacing: int24(vm.parseJsonInt(json, string.concat(base, ".tickSpacing"))),
            hooks: IHooks(vm.parseJsonAddress(json, string.concat(base, ".hooks")))
        });

        require(address(key.hooks) == hook, "DeployHookRegistry: recorded pool belongs to another hook");
        require(
            PoolId.unwrap(key.toId()) == vm.parseJsonBytes32(json, string.concat(base, ".poolId")),
            "DeployHookRegistry: recorded poolId does not match its key"
        );
    }

    function _list(HookRegistry registry, Listing memory listing) internal {
        (, bool exists) = registry.entryOf(listing.hook);
        if (exists) {
            console2.log("already registered, skipping", listing.hook);
            return;
        }
        uint256 id = registry.register(listing.hook, listing.name, listing.description, listing.pools);
        console2.log("registered hook", listing.hook);
        console2.log("entry id", id);
    }
}
