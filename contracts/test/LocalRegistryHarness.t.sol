// SPDX-License-Identifier: MIT

pragma solidity 0.8.28;

import { Test } from "forge-std/Test.sol";
import { LocalRegistryHarness } from "../src/LocalRegistryHarness.sol";

/// @notice Tests for the local-only CLI test harness
contract LocalRegistryHarnessTest is Test {
    LocalRegistryHarness internal harness;

    bytes32 internal constant KEY = bytes32(uint256(uint160(address(0xBEEF))));

    function setUp() public {
        harness = new LocalRegistryHarness();
    }

    function test_IsProofFresh_DefaultsFalse() public view {
        assertFalse(harness.isProofFresh(101));
    }

    function test_IsProofFresh_TrueWhenSetVerified() public {
        harness.setAgent(KEY, 101, true);
        assertTrue(harness.isVerifiedAgent(KEY));
        assertEq(harness.getAgentId(KEY), 101);
        assertTrue(harness.isProofFresh(101));
        assertFalse(harness.isProofFresh(102));
    }

    function test_IsProofFresh_FalseAfterSetUnverified() public {
        harness.setAgent(KEY, 101, true);
        harness.setAgent(KEY, 101, false);
        assertFalse(harness.isVerifiedAgent(KEY));
        assertFalse(harness.isProofFresh(101));
    }

    function test_HasHumanProof_DefaultsFalse() public view {
        assertFalse(harness.hasHumanProof(101));
    }

    function test_HasHumanProof_TrueAfterSetVerified() public {
        harness.setAgent(KEY, 101, true);
        assertTrue(harness.hasHumanProof(101));
    }

    function test_HasHumanProof_TrueAfterSetUnverified() public {
        harness.setAgent(KEY, 101, false);
        assertTrue(harness.hasHumanProof(101));
        assertFalse(harness.isProofFresh(101));
    }

    function test_HasHumanProof_FalseForDifferentUnsetId() public {
        harness.setAgent(KEY, 101, true);
        assertFalse(harness.hasHumanProof(102));
    }

    function test_HasHumanProof_FalseForZero() public {
        assertFalse(harness.hasHumanProof(0));
        harness.setAgent(KEY, 101, true);
        harness.setAgent(KEY, 0, true);
        assertFalse(harness.hasHumanProof(0));
        assertTrue(harness.hasHumanProof(101));
    }

    function test_HasHumanProof_StaysTrueForPreviousIdAfterKeyReassigned() public {
        harness.setAgent(KEY, 101, true);
        harness.setAgent(KEY, 202, false);
        assertEq(harness.getAgentId(KEY), 202);
        assertTrue(harness.hasHumanProof(101));
        assertTrue(harness.hasHumanProof(202));
    }
}
