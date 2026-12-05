// SPDX-License-Identifier: MIT

pragma solidity 0.8.28;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { ISelfAgentRegistryReader } from "./interfaces/ISelfAgentRegistryReader.sol";

/// @title SelfFreshnessChecker
/// @author Self Protocol
/// @notice ERC-8004 compatible real-time proof validation with freshness checks.
/// @dev Stateless view-only wrapper over SelfAgentRegistry.
///      Freshness is delegated to registry.isProofFresh, i.e. the registry's own proofExpiresAt,
///      which is extended by an in-place proof refresh and capped by document expiry.
///      Registration block age is returned for information only and does not affect the result,
///      because a refresh does not update agentRegisteredAt.
contract SelfFreshnessChecker is Ownable {
    /// @notice The SelfAgentRegistry used for proof and registration lookups
    ISelfAgentRegistryReader public immutable registry;

    /// @notice Legacy registration-age threshold (blocks). Default: 6,307,200 (~73 days at ~1s blocks).
    /// @dev Retained for ABI compatibility only; it no longer affects validateAgent, isValidAgent or
    ///      validateBatch. Applying it as an extra bound would mark refreshed agents as stale, since
    ///      refresh extends proofExpiresAt but not agentRegisteredAt.
    uint256 public freshnessThreshold;

    /// @dev Sized for 5s blocks (~1 year); ~73 days at Celo L2's ~1s blocks.
    uint256 private constant DEFAULT_FRESHNESS = 6_307_200;

    /// @param _registry Address of the deployed SelfAgentRegistry
    constructor(address _registry) Ownable(msg.sender) {
        registry = ISelfAgentRegistryReader(_registry);
        freshnessThreshold = DEFAULT_FRESHNESS;
    }

    /// @notice Validate an agent's current proof status with full details.
    /// @param agentId The agent to validate
    /// @return valid Whether the agent has an active human proof
    /// @return fresh Whether the proof is active and not expired (registry.isProofFresh)
    /// @return registeredAt The block number at which the agent was registered (informational)
    /// @return blockAge Number of blocks since registration (informational; not used for freshness)
    /// @return proofProvider The address of the provider that verified the agent
    function validateAgent(uint256 agentId)
        external
        view
        returns (bool valid, bool fresh, uint256 registeredAt, uint256 blockAge, address proofProvider)
    {
        valid = registry.hasHumanProof(agentId);
        registeredAt = registry.agentRegisteredAt(agentId);
        proofProvider = registry.getProofProvider(agentId);

        if (registeredAt > 0 && registeredAt <= block.number) {
            blockAge = block.number - registeredAt;
        }
        fresh = valid && registry.isProofFresh(agentId);
    }

    /// @notice Quick boolean check — is this agent valid and fresh?
    /// @param agentId The agent to check
    /// @return True if the agent has an active human proof that has not expired
    function isValidAgent(uint256 agentId) external view returns (bool) {
        return registry.hasHumanProof(agentId) && registry.isProofFresh(agentId);
    }

    /// @notice Set the legacy freshness threshold (owner-only).
    /// @dev Retained for ABI compatibility; the value no longer affects any validation result.
    /// @param blocks The new threshold in blocks
    function setFreshnessThreshold(uint256 blocks) external onlyOwner {
        freshnessThreshold = blocks;
    }

    /// @notice Batch validation — check multiple agents at once.
    /// @param agentIds Array of agent IDs to validate
    /// @return valid Array of booleans indicating if each agent has an active, unexpired proof
    function validateBatch(uint256[] calldata agentIds) external view returns (bool[] memory valid) {
        valid = new bool[](agentIds.length);
        for (uint256 i; i < agentIds.length; ++i) {
            valid[i] = registry.hasHumanProof(agentIds[i]) && registry.isProofFresh(agentIds[i]);
        }
    }

    /// @notice Provider metadata — returns the provider name.
    /// @return The provider name string
    function name() external pure returns (string memory) {
        return "Self Protocol";
    }

    /// @notice Provider metadata — returns the provider version.
    /// @return The version string
    function version() external pure returns (string memory) {
        return "1.1";
    }
}
