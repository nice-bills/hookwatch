// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Sepolia-only demo faucet: anyone can claim a small amount of both demo tokens
/// once per day, so site visitors can try a guarded swap from their own wallet.
contract DemoFaucet {
    IERC20 public immutable tokenA;
    IERC20 public immutable tokenB;
    uint256 public constant AMOUNT = 5e18;
    uint256 public constant COOLDOWN = 1 days;

    mapping(address => uint256) public lastClaim;

    error TooSoon(uint256 nextClaimAt);

    event Claimed(address indexed to, uint256 amount);

    constructor(IERC20 a, IERC20 b) {
        tokenA = a;
        tokenB = b;
    }

    function claim() external {
        uint256 last = lastClaim[msg.sender];
        if (last != 0 && block.timestamp < last + COOLDOWN) revert TooSoon(last + COOLDOWN);
        lastClaim[msg.sender] = block.timestamp;
        tokenA.transfer(msg.sender, AMOUNT);
        tokenB.transfer(msg.sender, AMOUNT);
        emit Claimed(msg.sender, AMOUNT);
    }
}
