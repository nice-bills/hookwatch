// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";

/// @title Hook Registry
/// @notice Permissionless directory of Uniswap v4 hooks and the pools they own: "ERC-8004, but for
///         Uniswap v4 hooks". What ERC-8004 does for agent identity, this does for hook identity.
/// @dev An entry here is the hook's identity: the directory record plus the ENS name
///      `<40-char-hex-hook>.hooks.hookwatch.eth`. Its reputation is HookWatch's on-chain
///      `ShortfallProof` record, and its validation is HookWatch's in-swap check. There is no
///      admin, no owner, no upgrade path and no delete: anyone may list a hook, only its
///      registrant may add pools to it, and anything written stays written.
contract HookRegistry {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    /// @notice A listed hook.
    /// @param hook The hook contract address (the first ENS label of its `hooks.hookwatch.eth` name).
    /// @param registrant The address that listed the hook; the only address that may add pools.
    /// @param registeredAt Block timestamp of the listing.
    /// @param name Short human name, 1 to 32 bytes.
    /// @param description Free-form description, at most 280 bytes.
    struct Entry {
        address hook;
        address registrant;
        uint64 registeredAt;
        string name;
        string description;
    }

    /// @notice Emitted when a hook is listed.
    event HookRegistered(address indexed hook, address indexed registrant, uint256 indexed id, string name);
    /// @notice Emitted for every pool attached to a hook, whether at registration or later.
    event PoolAdded(address indexed hook, bytes32 indexed poolId);

    /// @notice The v4 PoolManager used to prove each pool is initialized.
    IPoolManager public immutable manager;

    /// @notice Maximum pools that may be attached to one hook, ever.
    uint256 public constant MAX_POOLS = 16;
    /// @notice Maximum length of an entry name, in bytes.
    uint256 public constant MAX_NAME_BYTES = 32;
    /// @notice Maximum length of an entry description, in bytes.
    uint256 public constant MAX_DESCRIPTION_BYTES = 280;

    Entry[] private _entries;
    /// @dev hook => entry index + 1 (0 means not registered).
    mapping(address hook => uint256 indexPlusOne) private _indexPlusOne;
    mapping(address hook => PoolKey[] pools) private _pools;
    /// @dev hook => poolId => attached.
    mapping(address hook => mapping(bytes32 poolId => bool attached)) private _poolAttached;

    error ManagerZeroAddress();
    error HookHasNoCode(address hook);
    error AlreadyRegistered(address hook);
    error EmptyName();
    error NameTooLong(uint256 length);
    error DescriptionTooLong(uint256 length);
    error NotRegistered(address hook);
    error NotRegistrant(address hook, address caller);
    error HookMismatch(address hook, address poolHook);
    error PoolNotInitialized(bytes32 poolId);
    error DuplicatePool(address hook, bytes32 poolId);
    error TooManyPools(address hook, uint256 total);
    error InvalidIndex(uint256 index);

    constructor(IPoolManager _manager) {
        if (address(_manager) == address(0)) revert ManagerZeroAddress();
        manager = _manager;
    }

    /// @notice List `hook` with its metadata and, optionally, pools it already owns.
    /// @dev Permissionless: the caller becomes the registrant. Pools are checked against the
    ///      PoolManager, so an uninitialized pool or a pool owned by another hook cannot be listed.
    /// @return id The entry index, also the `HookRegistered` topic and the ENS subname seed.
    function register(address hook, string calldata name, string calldata description, PoolKey[] calldata pools)
        external
        returns (uint256 id)
    {
        if (hook.code.length == 0) revert HookHasNoCode(hook);
        if (_indexPlusOne[hook] != 0) revert AlreadyRegistered(hook);
        _checkMetadata(name, description);

        id = _entries.length;
        _entries.push(
            Entry({
                hook: hook,
                registrant: msg.sender,
                registeredAt: uint64(block.timestamp),
                name: name,
                description: description
            })
        );
        _indexPlusOne[hook] = id + 1;

        emit HookRegistered(hook, msg.sender, id, name);
        _addPools(hook, pools);
    }

    /// @notice Attach more pools to an already listed hook. Registrant only.
    function addPools(address hook, PoolKey[] calldata pools) external {
        uint256 indexPlusOne = _indexPlusOne[hook];
        if (indexPlusOne == 0) revert NotRegistered(hook);
        if (_entries[indexPlusOne - 1].registrant != msg.sender) revert NotRegistrant(hook, msg.sender);
        _addPools(hook, pools);
    }

    /// @notice Number of listed hooks.
    function count() external view returns (uint256) {
        return _entries.length;
    }

    /// @notice Entry by enumeration index (registration order).
    function entryAt(uint256 index) external view returns (Entry memory) {
        if (index >= _entries.length) revert InvalidIndex(index);
        return _entries[index];
    }

    /// @notice Entry for a hook address, if it is listed.
    function entryOf(address hook) external view returns (Entry memory entry, bool exists) {
        uint256 indexPlusOne = _indexPlusOne[hook];
        if (indexPlusOne == 0) return (entry, false);
        return (_entries[indexPlusOne - 1], true);
    }

    /// @notice Pools attached to a hook, in attachment order.
    function poolsOf(address hook) external view returns (PoolKey[] memory) {
        return _pools[hook];
    }

    function _checkMetadata(string calldata name, string calldata description) private pure {
        uint256 nameLength = bytes(name).length;
        if (nameLength == 0) revert EmptyName();
        if (nameLength > MAX_NAME_BYTES) revert NameTooLong(nameLength);
        uint256 descriptionLength = bytes(description).length;
        if (descriptionLength > MAX_DESCRIPTION_BYTES) revert DescriptionTooLong(descriptionLength);
    }

    function _addPools(address hook, PoolKey[] calldata pools) private {
        uint256 total = _pools[hook].length + pools.length;
        if (total > MAX_POOLS) revert TooManyPools(hook, total);

        for (uint256 i = 0; i < pools.length; i++) {
            PoolKey calldata key = pools[i];
            address poolHook = address(key.hooks);
            if (poolHook != hook) revert HookMismatch(hook, poolHook);

            PoolId poolId = key.toId();
            bytes32 poolIdBytes = PoolId.unwrap(poolId);
            if (_poolAttached[hook][poolIdBytes]) revert DuplicatePool(hook, poolIdBytes);

            (uint160 sqrtPriceX96,,,) = manager.getSlot0(poolId);
            if (sqrtPriceX96 == 0) revert PoolNotInitialized(poolIdBytes);

            _poolAttached[hook][poolIdBytes] = true;
            _pools[hook].push(key);
            emit PoolAdded(hook, poolIdBytes);
        }
    }
}
