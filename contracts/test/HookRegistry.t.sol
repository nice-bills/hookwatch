// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";

import {HookRegistry} from "../src/registry/HookRegistry.sol";

/// @notice Tests for the Hook Registry against a real v4 PoolManager.
contract HookRegistryTest is Test, Deployers {
    using PoolIdLibrary for PoolKey;

    uint160 constant FLAGS = uint160(Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG);
    bytes32 constant REGISTERED_SIG = keccak256("HookRegistered(address,address,uint256,string)");
    bytes32 constant POOL_ADDED_SIG = keccak256("PoolAdded(address,bytes32)");

    HookRegistry registry;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public {
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        registry = new HookRegistry(manager);
    }

    // ------------------------------------------------------------------ helpers

    function _deployHook(uint160 salt) internal returns (address h) {
        h = address(FLAGS | (salt << 100));
        deployCodeTo("TakeHooks.sol:DisclosedFeeHook", abi.encode(manager, uint256(30)), h);
    }

    function _initPool(address hook, uint24 fee, int24 tickSpacing) internal returns (PoolKey memory key) {
        (key,) = initPool(currency0, currency1, IHooks(hook), fee, tickSpacing, SQRT_PRICE_1_1);
    }

    function _pool(address hook) internal returns (PoolKey memory) {
        return _initPool(hook, 3000, 60);
    }

    function _one(PoolKey memory key) internal pure returns (PoolKey[] memory keys) {
        keys = new PoolKey[](1);
        keys[0] = key;
    }

    function _none() internal pure returns (PoolKey[] memory keys) {
        keys = new PoolKey[](0);
    }

    function _string(uint256 length) internal pure returns (string memory) {
        bytes memory b = new bytes(length);
        for (uint256 i; i < length; i++) {
            b[i] = "a";
        }
        return string(b);
    }

    /// @dev 16 distinct valid pool keys for one hook (4 fees x 4 tick spacings).
    function _sixteenPools(address hook) internal returns (PoolKey[] memory keys) {
        uint24[4] memory fees = [uint24(100), 500, 3000, 10_000];
        int24[4] memory spacings = [int24(1), 10, 60, 200];
        keys = new PoolKey[](16);
        uint256 n;
        for (uint256 i; i < 4; i++) {
            for (uint256 j; j < 4; j++) {
                keys[n++] = _initPool(hook, fees[i], spacings[j]);
            }
        }
    }

    // ------------------------------------------------------------- register happy

    function test_register_happyPath() public {
        address hook = _deployHook(1);
        PoolKey memory key = _pool(hook);

        vm.recordLogs();
        vm.prank(alice);
        uint256 id = registry.register(hook, "Disclosed 0.30% fee", "Takes a 0.30% fee.", _one(key));
        Vm.Log[] memory logs = vm.getRecordedLogs();

        assertEq(id, 0);
        assertEq(registry.count(), 1);

        HookRegistry.Entry memory entry = registry.entryAt(0);
        assertEq(entry.hook, hook);
        assertEq(entry.registrant, alice);
        assertEq(entry.registeredAt, uint64(block.timestamp));
        assertEq(bytes(entry.name), bytes("Disclosed 0.30% fee"));
        assertEq(bytes(entry.description), bytes("Takes a 0.30% fee."));

        (HookRegistry.Entry memory byHook, bool exists) = registry.entryOf(hook);
        assertTrue(exists);
        assertEq(byHook.hook, hook);
        assertEq(byHook.registrant, alice);
        assertEq(bytes(byHook.name), bytes("Disclosed 0.30% fee"));

        PoolKey[] memory pools = registry.poolsOf(hook);
        assertEq(pools.length, 1);
        assertEq(PoolId.unwrap(pools[0].toId()), PoolId.unwrap(key.toId()));
        assertEq(address(pools[0].hooks), hook);

        bool sawRegistered;
        bool sawPool;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] == REGISTERED_SIG) {
                sawRegistered = true;
                assertEq(address(uint160(uint256(logs[i].topics[1]))), hook);
                assertEq(address(uint160(uint256(logs[i].topics[2]))), alice);
                assertEq(uint256(logs[i].topics[3]), 0);
                assertEq(abi.decode(logs[i].data, (string)), "Disclosed 0.30% fee");
            }
            if (logs[i].topics[0] == POOL_ADDED_SIG) {
                sawPool = true;
                assertEq(address(uint160(uint256(logs[i].topics[1]))), hook);
                assertEq(logs[i].topics[2], PoolId.unwrap(key.toId()));
            }
        }
        assertTrue(sawRegistered, "HookRegistered must be emitted");
        assertTrue(sawPool, "PoolAdded must be emitted");
    }

    function test_register_noPools() public {
        address hook = _deployHook(2);
        uint256 id = registry.register(hook, "Bare hook", "", _none());

        assertEq(id, 0);
        assertEq(registry.poolsOf(hook).length, 0);
    }

    function test_register_permissionless() public {
        address hook = _deployHook(3);

        vm.prank(bob);
        registry.register(hook, "Anyone can list", "", _none());

        (HookRegistry.Entry memory entry, bool exists) = registry.entryOf(hook);
        assertTrue(exists);
        assertEq(entry.registrant, bob);
    }

    function test_register_acceptsMaxLengthStrings() public {
        address hook = _deployHook(4);
        string memory name = _string(32);
        string memory description = _string(280);

        registry.register(hook, name, description, _none());

        HookRegistry.Entry memory entry = registry.entryAt(0);
        assertEq(bytes(entry.name).length, 32);
        assertEq(bytes(entry.description).length, 280);
    }

    // ------------------------------------------------------------ register reverts

    function test_register_revertsHookWithoutCode() public {
        address hook = makeAddr("eoa");

        vm.expectRevert(abi.encodeWithSelector(HookRegistry.HookHasNoCode.selector, hook));
        registry.register(hook, "No code", "", _none());
    }

    function test_register_revertsAlreadyRegistered() public {
        address hook = _deployHook(5);
        registry.register(hook, "First", "", _none());

        vm.expectRevert(abi.encodeWithSelector(HookRegistry.AlreadyRegistered.selector, hook));
        registry.register(hook, "Second", "", _none());
    }

    function test_register_revertsEmptyName() public {
        address hook = _deployHook(6);

        vm.expectRevert(HookRegistry.EmptyName.selector);
        registry.register(hook, "", "", _none());
    }

    function test_register_revertsNameTooLong() public {
        address hook = _deployHook(7);

        vm.expectRevert(abi.encodeWithSelector(HookRegistry.NameTooLong.selector, 33));
        registry.register(hook, _string(33), "", _none());
    }

    function test_register_revertsDescriptionTooLong() public {
        address hook = _deployHook(8);

        vm.expectRevert(abi.encodeWithSelector(HookRegistry.DescriptionTooLong.selector, 281));
        registry.register(hook, "Fine", _string(281), _none());
    }

    function test_register_revertsWrongHookPool() public {
        address hook = _deployHook(9);
        address other = address(0xBEEF);
        PoolKey memory key = PoolKey(currency0, currency1, 3000, 60, IHooks(other));

        vm.expectRevert(abi.encodeWithSelector(HookRegistry.HookMismatch.selector, hook, other));
        registry.register(hook, "Wrong pool", "", _one(key));
    }

    function test_register_revertsUninitializedPool() public {
        address hook = _deployHook(10);
        PoolKey memory key = PoolKey(currency0, currency1, 3000, 60, IHooks(hook));
        bytes32 poolId = PoolId.unwrap(key.toId());

        vm.expectRevert(abi.encodeWithSelector(HookRegistry.PoolNotInitialized.selector, poolId));
        registry.register(hook, "Uninitialized", "", _one(key));
    }

    function test_register_revertsDuplicatePoolInOneCall() public {
        address hook = _deployHook(11);
        PoolKey memory key = _pool(hook);
        PoolKey[] memory keys = new PoolKey[](2);
        keys[0] = key;
        keys[1] = key;
        bytes32 poolId = PoolId.unwrap(key.toId());

        vm.expectRevert(abi.encodeWithSelector(HookRegistry.DuplicatePool.selector, hook, poolId));
        registry.register(hook, "Duplicate", "", keys);
    }

    function test_register_revertsTooManyPools() public {
        address hook = _deployHook(12);
        PoolKey[] memory keys = _sixteenPools(hook);

        PoolKey[] memory seventeen = new PoolKey[](17);
        for (uint256 i; i < 16; i++) {
            seventeen[i] = keys[i];
        }
        seventeen[16] = _initPool(hook, 4000, 5);

        vm.expectRevert(abi.encodeWithSelector(HookRegistry.TooManyPools.selector, hook, 17));
        registry.register(hook, "Seventeen", "", seventeen);
    }

    function test_register_allowsExactlySixteenPools() public {
        address hook = _deployHook(13);
        PoolKey[] memory keys = _sixteenPools(hook);

        registry.register(hook, "Sixteen", "", keys);

        assertEq(registry.poolsOf(hook).length, 16);
    }

    // -------------------------------------------------------------- addPools

    function test_addPools_byRegistrant() public {
        address hook = _deployHook(14);
        vm.prank(alice);
        registry.register(hook, "Grows", "", _none());
        PoolKey memory first = _pool(hook);

        vm.prank(alice);
        registry.addPools(hook, _one(first));

        PoolKey[] memory pools = registry.poolsOf(hook);
        assertEq(pools.length, 1);
        assertEq(PoolId.unwrap(pools[0].toId()), PoolId.unwrap(first.toId()));
    }

    function test_addPools_emitsPoolAdded() public {
        address hook = _deployHook(15);
        registry.register(hook, "Grows", "", _none());
        PoolKey memory key = _pool(hook);

        vm.recordLogs();
        registry.addPools(hook, _one(key));
        Vm.Log[] memory logs = vm.getRecordedLogs();

        bool sawPool;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] == POOL_ADDED_SIG) {
                sawPool = true;
                assertEq(address(uint160(uint256(logs[i].topics[1]))), hook);
                assertEq(logs[i].topics[2], PoolId.unwrap(key.toId()));
            }
        }
        assertTrue(sawPool);
    }

    function test_addPools_byNonRegistrantReverts() public {
        address hook = _deployHook(16);
        registry.register(hook, "Mine", "", _none());
        PoolKey memory key = _pool(hook);

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(HookRegistry.NotRegistrant.selector, hook, bob));
        registry.addPools(hook, _one(key));
    }

    function test_addPools_unregisteredHookReverts() public {
        address hook = _deployHook(17);
        PoolKey memory key = _pool(hook);

        vm.expectRevert(abi.encodeWithSelector(HookRegistry.NotRegistered.selector, hook));
        registry.addPools(hook, _one(key));
    }

    function test_addPools_duplicateAcrossCallsReverts() public {
        address hook = _deployHook(18);
        PoolKey memory key = _pool(hook);
        registry.register(hook, "Mine", "", _one(key));
        bytes32 poolId = PoolId.unwrap(key.toId());

        vm.expectRevert(abi.encodeWithSelector(HookRegistry.DuplicatePool.selector, hook, poolId));
        registry.addPools(hook, _one(key));
    }

    function test_addPools_wrongHookPoolReverts() public {
        address hook = _deployHook(19);
        registry.register(hook, "Mine", "", _none());
        address other = address(0xBEEF);
        PoolKey memory key = PoolKey(currency0, currency1, 3000, 60, IHooks(other));

        vm.expectRevert(abi.encodeWithSelector(HookRegistry.HookMismatch.selector, hook, other));
        registry.addPools(hook, _one(key));
    }

    function test_addPools_uninitializedPoolReverts() public {
        address hook = _deployHook(20);
        registry.register(hook, "Mine", "", _none());
        PoolKey memory key = PoolKey(currency0, currency1, 3000, 60, IHooks(hook));
        bytes32 poolId = PoolId.unwrap(key.toId());

        vm.expectRevert(abi.encodeWithSelector(HookRegistry.PoolNotInitialized.selector, poolId));
        registry.addPools(hook, _one(key));
    }

    function test_addPools_capAcrossCallsReverts() public {
        address hook = _deployHook(21);
        PoolKey[] memory keys = _sixteenPools(hook);
        registry.register(hook, "Full", "", keys);

        PoolKey memory extra = _initPool(hook, 4000, 5);
        vm.expectRevert(abi.encodeWithSelector(HookRegistry.TooManyPools.selector, hook, 17));
        registry.addPools(hook, _one(extra));

        assertEq(registry.poolsOf(hook).length, 16);
    }

    // ------------------------------------------------------------- enumeration

    function test_enumeration_orderAndLookup() public {
        address first = _deployHook(22);
        address second = _deployHook(23);

        vm.prank(alice);
        uint256 firstId = registry.register(first, "First", "", _none());
        vm.prank(bob);
        uint256 secondId = registry.register(second, "Second", "", _none());

        assertEq(firstId, 0);
        assertEq(secondId, 1);
        assertEq(registry.count(), 2);
        assertEq(registry.entryAt(0).hook, first);
        assertEq(registry.entryAt(1).hook, second);
        assertEq(registry.entryAt(0).registrant, alice);
        assertEq(registry.entryAt(1).registrant, bob);

        (, bool existsFirst) = registry.entryOf(first);
        (, bool existsSecond) = registry.entryOf(second);
        assertTrue(existsFirst);
        assertTrue(existsSecond);
    }

    function test_entryOf_unknownHookReturnsFalse() public view {
        (HookRegistry.Entry memory entry, bool exists) = registry.entryOf(address(0xCAFE));
        assertFalse(exists);
        assertEq(entry.hook, address(0));
        assertEq(entry.registrant, address(0));
        assertEq(bytes(entry.name).length, 0);
    }

    function test_entryAt_outOfRangeReverts() public {
        vm.expectRevert(abi.encodeWithSelector(HookRegistry.InvalidIndex.selector, 0));
        registry.entryAt(0);
    }

    function test_poolsOf_unknownHookIsEmpty() public view {
        assertEq(registry.poolsOf(address(0xCAFE)).length, 0);
    }

    // ---------------------------------------------------------------- fuzz

    function testFuzz_register_acceptsValidNames(uint8 length) public {
        uint256 nameLength = bound(length, 1, 32);
        address hook = _deployHook(24);

        registry.register(hook, _string(nameLength), "", _none());

        assertEq(bytes(registry.entryAt(0).name).length, nameLength);
    }

    function testFuzz_register_acceptsValidDescriptions(uint16 length) public {
        uint256 descriptionLength = bound(length, 0, 280);
        address hook = _deployHook(25);

        registry.register(hook, "Name", _string(descriptionLength), _none());

        assertEq(bytes(registry.entryAt(0).description).length, descriptionLength);
    }

    function testFuzz_register_rejectsOverlongDescription(uint16 length) public {
        uint256 descriptionLength = bound(length, 281, 2_000);
        address hook = _deployHook(26);

        vm.expectRevert(abi.encodeWithSelector(HookRegistry.DescriptionTooLong.selector, descriptionLength));
        registry.register(hook, "Name", _string(descriptionLength), _none());
    }

    // ------------------------------------------------------------- constructor

    function test_constructor_revertsZeroManager() public {
        vm.expectRevert(HookRegistry.ManagerZeroAddress.selector);
        new HookRegistry(IPoolManager(address(0)));
    }

    function test_managerImmutable() public view {
        assertEq(address(registry.manager()), address(manager));
    }
}
