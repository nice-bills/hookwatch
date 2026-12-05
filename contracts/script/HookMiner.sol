// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Finds a CREATE2 salt that makes a contract land on an address carrying the
/// v4 hook permission bits it needs. Same idea as the Uniswap `HookMiner`, but kept
/// locally because this v4-periphery checkout does not ship it.
///
/// The hook is deployed through the canonical deterministic deployment proxy, so the
/// address is CREATE2(proxy, salt, keccak256(creationCode ++ constructorArgs)).
library HookMiner {
    /// @dev The low 14 bits of a v4 hook address encode its permissions.
    uint160 internal constant FLAG_MASK = uint160((1 << 14) - 1);

    error HookNotFound(uint160 flags, bytes32 initCodeHash, address deployer);
    error MaxIterationsReached();

    /// @param flags Permission bits the address must carry (masked to 14 bits).
    /// @param creationCode Contract creation bytecode (`type(Hook).creationCode`).
    /// @param constructorArgs ABI-encoded constructor arguments.
    /// @param deployer Address that will execute CREATE2 (the deterministic proxy).
    /// @return hookAddress Predicted deployment address with the wanted flags.
    /// @return salt Salt to use with the deployer.
    function find(uint160 flags, bytes memory creationCode, bytes memory constructorArgs, address deployer)
        internal
        view
        returns (address hookAddress, bytes32 salt)
    {
        uint160 target = flags & FLAG_MASK;
        bytes32 initCodeHash = keccak256(abi.encodePacked(creationCode, constructorArgs));

        for (uint256 i; i < 500_000; i++) {
            bytes32 candidateSalt = bytes32(i);
            address candidate = address(
                uint160(
                    uint256(
                        keccak256(abi.encodePacked(bytes1(0xff), deployer, candidateSalt, initCodeHash))
                    )
                )
            );
            // Skip addresses already used on the fork so CREATE2 cannot collide.
            if ((uint160(candidate) & FLAG_MASK) == target && candidate.code.length == 0) {
                return (candidate, candidateSalt);
            }
        }
        revert MaxIterationsReached();
    }

    /// @notice Predict the CREATE2 address without scanning.
    function computeAddress(address deployer, bytes32 salt, bytes32 initCodeHash) internal pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), deployer, salt, initCodeHash)))));
    }
}
