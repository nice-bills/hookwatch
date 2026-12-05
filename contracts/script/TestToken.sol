// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Plain 18-decimal demo ERC20. The deployer gets an initial supply and is the
/// only address allowed to mint more (used by the deploy script to seed pool liquidity).
contract TestToken is ERC20 {
    uint256 public constant INITIAL_SUPPLY = 1_000_000e18;

    /// @notice The address that deployed this token (the deploy script's broadcaster).
    address public immutable deployer;

    error NotDeployer();

    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {
        deployer = msg.sender;
        _mint(msg.sender, INITIAL_SUPPLY);
    }

    /// @notice Mint new tokens. Deployer only, so the demo supply stays predictable.
    function mint(address to, uint256 amount) external {
        if (msg.sender != deployer) revert NotDeployer();
        _mint(to, amount);
    }
}
