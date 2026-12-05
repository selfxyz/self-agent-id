// SPDX-License-Identifier: MIT

pragma solidity 0.8.28;

import { Test } from "forge-std/Test.sol";
import { SelfFreshnessChecker } from "../src/SelfFreshnessChecker.sol";
import { SelfAgentRegistry } from "../src/SelfAgentRegistry.sol";
import { SelfHumanProofProvider } from "../src/SelfHumanProofProvider.sol";
import { ProxyRoot } from "../src/upgradeable/ProxyRoot.sol";
import { ISelfVerificationRoot } from "@selfxyz/contracts/contracts/interfaces/ISelfVerificationRoot.sol";
import { IIdentityVerificationHubV2 } from "@selfxyz/contracts/contracts/interfaces/IIdentityVerificationHubV2.sol";

/// @notice Minimal mock registry for validation testing
contract MockRegistryValidation {
    mapping(uint256 => bool) public _hasProof;
    mapping(uint256 => address) public _provider;
    mapping(uint256 => uint256) public _registeredAt;
    mapping(uint256 => uint256) public _expiresAt;

    function setAgent(
        uint256 agentId,
        bool hasProof,
        address provider,
        uint256 registeredAt,
        uint256 expiresAt
    )
        external
    {
        _hasProof[agentId] = hasProof;
        _provider[agentId] = provider;
        _registeredAt[agentId] = registeredAt;
        _expiresAt[agentId] = expiresAt;
    }

    function setExpiresAt(uint256 agentId, uint256 expiresAt) external {
        _expiresAt[agentId] = expiresAt;
    }

    function hasHumanProof(uint256 agentId) external view returns (bool) {
        return _hasProof[agentId];
    }

    function getProofProvider(uint256 agentId) external view returns (address) {
        return _provider[agentId];
    }

    function agentRegisteredAt(uint256 agentId) external view returns (uint256) {
        return _registeredAt[agentId];
    }

    /// @dev Mirrors SelfAgentRegistry.isProofFresh
    function isProofFresh(uint256 agentId) external view returns (bool) {
        return _hasProof[agentId] && block.timestamp < _expiresAt[agentId];
    }

    function proofExpiresAt(uint256 agentId) external view returns (uint256) {
        return _expiresAt[agentId];
    }
}

contract SelfFreshnessCheckerTest is Test {
    SelfFreshnessChecker val;
    MockRegistryValidation registry;
    address fakeProvider = makeAddr("provider");

    uint256 constant T0 = 1_700_000_000;

    function setUp() public {
        vm.warp(T0);
        registry = new MockRegistryValidation();
        val = new SelfFreshnessChecker(address(registry));

        // Agent 1: verified, registered at block 10, proof valid for 365 days
        registry.setAgent(1, true, fakeProvider, 10, T0 + 365 days);
        // Agent 2: no proof
        registry.setAgent(2, false, address(0), 0, 0);
        // Agent 3: verified, registered at block 1, proof already expired
        registry.setAgent(3, true, fakeProvider, 1, T0 - 1);
    }

    function test_ValidateAgent_Valid() public {
        vm.roll(100);
        (bool valid, bool fresh, uint256 registeredAt, uint256 blockAge, address provider) = val.validateAgent(1);
        assertTrue(valid);
        assertTrue(fresh);
        assertEq(registeredAt, 10);
        assertEq(blockAge, 90);
        assertEq(provider, fakeProvider);
    }

    function test_ValidateAgent_ExpiredProofIsValidButNotFresh() public {
        vm.roll(100);
        (bool valid, bool fresh, uint256 registeredAt, uint256 blockAge,) = val.validateAgent(3);
        assertTrue(valid);
        assertFalse(fresh);
        assertEq(registeredAt, 1);
        assertEq(blockAge, 99);
    }

    function test_ValidateAgent_NoProof() public {
        vm.roll(100);
        (bool valid, bool fresh,,,) = val.validateAgent(2);
        assertFalse(valid);
        assertFalse(fresh);
    }

    function test_ValidateAgent_Nonexistent() public {
        vm.roll(100);
        (bool valid, bool fresh,,,) = val.validateAgent(999);
        assertFalse(valid);
        assertFalse(fresh);
    }

    function test_IsValidAgent() public {
        vm.roll(100);
        assertTrue(val.isValidAgent(1));
        assertFalse(val.isValidAgent(2));
        assertFalse(val.isValidAgent(3));
        assertFalse(val.isValidAgent(999));
    }

    function test_FreshnessFollowsProofExpiry() public {
        vm.roll(100);
        assertTrue(val.isValidAgent(1));
        // Expiry boundary is exclusive, matching isProofFresh
        vm.warp(T0 + 365 days - 1);
        assertTrue(val.isValidAgent(1));
        vm.warp(T0 + 365 days);
        assertFalse(val.isValidAgent(1));
    }

    function test_FreshnessThresholdDoesNotAffectResult() public {
        // A tiny threshold no longer marks agents stale by registration age
        val.setFreshnessThreshold(0);
        vm.roll(1_000_000);
        assertTrue(val.isValidAgent(1));
        (, bool fresh,, uint256 blockAge,) = val.validateAgent(1);
        assertTrue(fresh);
        assertEq(blockAge, 1_000_000 - 10);
        // A large threshold does not make an expired proof fresh
        val.setFreshnessThreshold(type(uint256).max);
        assertFalse(val.isValidAgent(3));
    }

    function test_SetFreshnessThreshold_UpdatesValue() public {
        val.setFreshnessThreshold(50);
        assertEq(val.freshnessThreshold(), 50);
    }

    function test_SetFreshnessThreshold_OnlyOwner() public {
        address nonOwner = makeAddr("nonOwner");
        vm.prank(nonOwner);
        vm.expectRevert();
        val.setFreshnessThreshold(1);
    }

    function test_BatchValidation() public {
        vm.roll(100);
        uint256[] memory ids = new uint256[](4);
        ids[0] = 1;
        ids[1] = 2;
        ids[2] = 3;
        ids[3] = 999;
        bool[] memory results = val.validateBatch(ids);
        assertTrue(results[0]);
        assertFalse(results[1]);
        assertFalse(results[2]);
        assertFalse(results[3]);

        // Extending the expiry (as a refresh does) makes agent 3 fresh again
        registry.setExpiresAt(3, T0 + 1 days);
        results = val.validateBatch(ids);
        assertTrue(results[2]);
    }

    function test_Metadata() public view {
        assertEq(val.name(), "Self Protocol");
        assertEq(val.version(), "1.1");
    }
}

/// @notice SelfFreshnessChecker against a real SelfAgentRegistry proxy (Hub V2 callback mocked)
contract SelfFreshnessCheckerRegistryTest is Test {
    SelfAgentRegistry registry;
    SelfHumanProofProvider selfProvider;
    SelfFreshnessChecker checker;

    address owner = makeAddr("owner");
    address hubMock = makeAddr("hub");
    address human1 = makeAddr("human1");
    bytes32 agentKey1 = bytes32(uint256(uint160(human1)));
    uint256 nullifier1 = 111_111;
    bytes32 fakeConfigId = bytes32(uint256(0xc0de));

    function setUp() public {
        vm.mockCall(
            hubMock,
            abi.encodeWithSelector(IIdentityVerificationHubV2.setVerificationConfigV2.selector),
            abi.encode(fakeConfigId)
        );
        SelfAgentRegistry impl = new SelfAgentRegistry();
        registry = SelfAgentRegistry(
            address(new ProxyRoot(address(impl), abi.encodeCall(SelfAgentRegistry.initialize, (hubMock, owner))))
        );
        selfProvider = new SelfHumanProofProvider(hubMock, registry.scope());
        vm.prank(owner);
        registry.setSelfProofProvider(address(selfProvider));

        checker = new SelfFreshnessChecker(address(registry));
    }

    function _encodedOutput(address humanAddr, uint256 nullifier) internal pure returns (bytes memory) {
        string[] memory names = new string[](3);
        names[0] = "ALICE";
        names[1] = "";
        names[2] = "SMITH";
        ISelfVerificationRoot.GenericDiscloseOutputV2 memory output = ISelfVerificationRoot.GenericDiscloseOutputV2({
            attestationId: bytes32(uint256(1)),
            userIdentifier: uint256(uint160(humanAddr)),
            nullifier: nullifier,
            forbiddenCountriesListPacked: [uint256(0), uint256(0), uint256(0), uint256(0)],
            issuingState: "GBR",
            name: names,
            idNumber: "123456789",
            nationality: "GBR",
            dateOfBirth: "950101",
            gender: "F",
            expiryDate: "300101", // 2030-01-01; later than every timestamp used below
            olderThan: 0,
            ofac: [false, false, false]
        });
        return abi.encode(output);
    }

    function _register() internal returns (uint256 agentId) {
        vm.prank(hubMock);
        registry.onVerificationSuccess(_encodedOutput(human1, nullifier1), abi.encodePacked(uint8(0x52), uint8(0)));
        agentId = registry.getAgentId(agentKey1);
    }

    function _refresh(uint256 agentId) internal {
        vm.prank(hubMock);
        registry.onVerificationSuccess(
            _encodedOutput(human1, nullifier1), abi.encodePacked(uint8(0x46), uint8(0), agentId)
        );
    }

    function test_Checker_FreshForNewlyRegisteredAgent() public {
        uint256 agentId = _register();
        (bool valid, bool fresh, uint256 registeredAt, uint256 blockAge,) = checker.validateAgent(agentId);
        assertTrue(valid);
        assertTrue(fresh);
        assertEq(registeredAt, block.number);
        assertEq(blockAge, 0);
        assertTrue(checker.isValidAgent(agentId));
    }

    function test_Checker_NotFreshAfterProofExpiryWithSmallBlockAge() public {
        uint256 agentId = _register();
        uint256 startBlock = block.number;
        vm.roll(startBlock + 1);
        vm.warp(registry.proofExpiresAt(agentId));

        (bool valid, bool fresh,, uint256 blockAge,) = checker.validateAgent(agentId);
        assertTrue(valid);
        assertFalse(fresh);
        assertEq(blockAge, 1);
        assertFalse(checker.isValidAgent(agentId));

        uint256[] memory ids = new uint256[](1);
        ids[0] = agentId;
        assertFalse(checker.validateBatch(ids)[0]);
    }

    function test_Checker_FreshAfterRefreshWithLargeBlockAge() public {
        uint256 agentId = _register();
        uint256 registeredBlock = block.number;
        uint256 largeAge = checker.freshnessThreshold() + 1;

        vm.roll(registeredBlock + largeAge);
        vm.warp(registry.proofExpiresAt(agentId) + 1);
        assertFalse(checker.isValidAgent(agentId));

        _refresh(agentId);

        (bool valid, bool fresh, uint256 registeredAt, uint256 blockAge,) = checker.validateAgent(agentId);
        assertTrue(valid);
        assertTrue(fresh);
        assertEq(registeredAt, registeredBlock);
        assertEq(blockAge, largeAge);
        assertTrue(checker.isValidAgent(agentId));

        uint256[] memory ids = new uint256[](1);
        ids[0] = agentId;
        assertTrue(checker.validateBatch(ids)[0]);
    }

    function test_Checker_NotValidAfterRevoke() public {
        uint256 agentId = _register();
        vm.prank(human1);
        registry.selfDeregister(agentId);

        (bool valid, bool fresh, uint256 registeredAt, uint256 blockAge,) = checker.validateAgent(agentId);
        assertFalse(valid);
        assertFalse(fresh);
        assertEq(registeredAt, 0);
        assertEq(blockAge, 0);
        assertFalse(checker.isValidAgent(agentId));
    }

    function test_AgentRegisteredAtZeroAfterRevoke() public {
        vm.roll(42);
        uint256 agentId = _register();
        assertEq(registry.agentRegisteredAt(agentId), 42);

        vm.prank(human1);
        registry.selfDeregister(agentId);
        assertEq(registry.agentRegisteredAt(agentId), 0);
    }

    function test_IsVerifiedAgent_FalseAfterExpiryTrueAfterRefresh() public {
        uint256 agentId = _register();
        assertTrue(registry.isVerifiedAgent(agentKey1));

        vm.warp(registry.proofExpiresAt(agentId) - 1);
        assertTrue(registry.isVerifiedAgent(agentKey1));

        vm.warp(registry.proofExpiresAt(agentId));
        assertFalse(registry.isVerifiedAgent(agentKey1));
        // Proof still exists; only freshness lapsed
        assertTrue(registry.hasHumanProof(agentId));

        _refresh(agentId);
        assertTrue(registry.isVerifiedAgent(agentKey1));
    }
}
