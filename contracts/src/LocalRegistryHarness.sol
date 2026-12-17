// SPDX-License-Identifier: MIT

pragma solidity 0.8.28;

/// @title LocalRegistryHarness
/// @author Self Protocol
/// @notice Local integration harness for CLI tests.
/// @dev Exposes only the read surface the CLIs need plus a test-only setter.
contract LocalRegistryHarness {
    /// @dev Tracks whether each agent key is verified
    mapping(bytes32 => bool) private _verified;
    /// @dev Maps agent keys to their agent IDs
    mapping(bytes32 => uint256) private _agentIdByKey;
    /// @dev Tracks whether each agent ID was last set as verified (test-only freshness stand-in)
    mapping(uint256 => bool) private _freshByAgentId;
    /// @dev Tracks whether each nonzero agent ID has ever been set via setAgent (test-only human-proof stand-in)
    mapping(uint256 => bool) private _hasProofByAgentId;

    /// @notice Set an agent's verification state and ID (test-only)
    function setAgent(bytes32 agentKey, uint256 agentId, bool isVerified) external {
        _verified[agentKey] = isVerified;
        _agentIdByKey[agentKey] = agentId;
        _freshByAgentId[agentId] = isVerified;
        if (agentId != 0) {
            _hasProofByAgentId[agentId] = true;
        }
    }

    /// @notice Check if an agent key is currently verified
    function isVerifiedAgent(bytes32 agentKey) external view returns (bool) {
        return _verified[agentKey];
    }

    /// @notice Get the agent ID for a given agent key
    function getAgentId(bytes32 agentKey) external view returns (uint256) {
        return _agentIdByKey[agentKey];
    }

    /// @notice Check if an agent ID's proof is fresh (test-only: true iff last set via setAgent as verified)
    function isProofFresh(uint256 agentId) external view returns (bool) {
        return _freshByAgentId[agentId];
    }

    /// @notice Check if an agent ID has a human proof (test-only: true iff a nonzero ID was ever set via setAgent)
    function hasHumanProof(uint256 agentId) external view returns (bool) {
        return _hasProofByAgentId[agentId];
    }
}
