// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {DemoFaucet} from "../src/faucet/DemoFaucet.sol";
import {TestToken} from "../script/TestToken.sol";

contract DemoFaucetTest is Test {
    TestToken a;
    TestToken b;
    DemoFaucet f;
    address alice = address(0xA11CE);

    function setUp() public {
        a = new TestToken("A", "A");
        b = new TestToken("B", "B");
        f = new DemoFaucet(a, b);
        a.transfer(address(f), 100e18);
        b.transfer(address(f), 100e18);
    }

    function test_claimOncePerDay() public {
        vm.warp(1000);
        vm.prank(alice);
        f.claim();
        assertEq(a.balanceOf(alice), 5e18);
        assertEq(b.balanceOf(alice), 5e18);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(DemoFaucet.TooSoon.selector, 1000 + 1 days));
        f.claim();
        vm.warp(1000 + 1 days);
        vm.prank(alice);
        f.claim();
        assertEq(a.balanceOf(alice), 10e18);
    }

    function test_emptyFaucetReverts() public {
        for (uint160 i = 1; i <= 20; i++) {
            vm.prank(address(i));
            f.claim();
        }
        vm.prank(address(21));
        vm.expectRevert();
        f.claim();
    }
}
