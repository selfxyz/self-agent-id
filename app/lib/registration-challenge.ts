// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/**
 * ECDSA registration challenge for server-generated agent keys ("K" and "W").
 *
 * Kept in the app (rather than imported from @selfxyz/agent-sdk) so the
 * signed format always matches the deployed registry, independent of which
 * published SDK version the app resolves.
 */

import { ethers } from "ethers";

/**
 * Compute the registration challenge hash an ECDSA agent signs.
 *
 * Must match the registry's _verifyAgentSignature message format:
 * keccak256(abi.encodePacked("self-agent-id:register:v2:", human, chainId,
 * registry, nonce, guardian, uint8(configIndex), uint8(action))). The guardian,
 * config index and action ("K" or "W") are signed, so they must equal what the
 * userData encodes; a "K" signature never verifies as "W" and vice versa.
 *
 * @param params.humanAddress - Human identifier (the human's wallet for
 *   linked, the agent's own address for wallet-free).
 * @param params.chainId - Chain ID of the registry.
 * @param params.registryAddress - Registry address.
 * @param params.nonce - The agent's current agentNonces value on the registry.
 * @param params.guardian - Guardian address placed in userData; omit for none
 *   (zero address, and always for linked "K" registrations).
 * @param params.configIndex - Verification config index (0-5) placed in userData.
 * @param params.action - userData action: "K" (linked) or "W" (wallet-free).
 * @returns 0x-prefixed keccak256 hash.
 * @throws If an address is malformed, or the config index or action is invalid.
 */
export function computeRegistrationChallengeHash(params: {
  humanAddress: string;
  chainId: bigint | number;
  registryAddress: string;
  nonce: bigint | number;
  guardian?: string;
  configIndex: number;
  action: "K" | "W";
}): string {
  const { configIndex, action } = params;
  if (!Number.isInteger(configIndex) || configIndex < 0 || configIndex > 5) {
    throw new Error(`Invalid config index: ${configIndex}. Expected 0..5.`);
  }
  if (action !== "K" && action !== "W") {
    throw new Error(`Invalid registration action: ${String(action)}`);
  }
  return ethers.keccak256(
    ethers.solidityPacked(
      [
        "string",
        "address",
        "uint256",
        "address",
        "uint256",
        "address",
        "uint8",
        "uint8",
      ],
      [
        "self-agent-id:register:v2:",
        params.humanAddress,
        params.chainId,
        params.registryAddress,
        params.nonce,
        params.guardian ?? ethers.ZeroAddress,
        configIndex,
        action.charCodeAt(0),
      ],
    ),
  );
}

/**
 * Sign the registration challenge (EIP-191 personal sign) with the agent key.
 *
 * @param agentPrivateKey - Hex-encoded private key of the agent wallet.
 * @param params - Same inputs as {@link computeRegistrationChallengeHash}.
 * @returns The r/s/v signature parts (v is 27 or 28) and the signed hash.
 * @throws If the private key, an address or the config index is invalid.
 */
export async function signRegistrationChallenge(
  agentPrivateKey: string,
  params: Parameters<typeof computeRegistrationChallengeHash>[0],
): Promise<{ r: string; s: string; v: number; messageHash: string }> {
  const messageHash = computeRegistrationChallengeHash(params);
  const signature = await new ethers.Wallet(agentPrivateKey).signMessage(
    ethers.getBytes(messageHash),
  );
  const sig = ethers.Signature.from(signature);
  return { r: sig.r, s: sig.s, v: sig.v, messageHash };
}
