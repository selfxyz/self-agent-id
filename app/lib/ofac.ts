// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/**
 * Decides whether an agent passed OFAC screening.
 *
 * Self Hub V2 reports `bool[3] ofac` (`true` = that check found no sanctions
 * match) and the registry stores it verbatim, whatever config was used:
 * - `ofac[0]`: document (passport) number. Only computed for e-passports; the
 *   hub hard-codes it to `false` for EU ID cards, Aadhaar and KYC documents.
 * - `ofac[1]`: name and date of birth. Computed for every document type.
 * - `ofac[2]`: name and year of birth. Computed for every document type.
 *
 * The flags alone are not enough. The document type is not stored on-chain, so
 * `[false, true, true]` is either an ID card that passed or a passport whose
 * number is on the list. Only the registry's OFAC configs (indexes 3-5) make
 * the hub reject a proof that fails any check for its document type, so the
 * agent must also be registered under one of those.
 */

import { ethers } from "ethers";
import type { TypedRegistryContract } from "@/lib/contract-types";

/** Registry indexes of the verification configs that enforce OFAC. */
const OFAC_CONFIG_INDEXES = [3n, 4n, 5n];

/**
 * Whether an agent passed an OFAC screening that the hub enforced.
 *
 * True only when both name-based checks passed and the agent is registered
 * under an OFAC config. Agents with no stored config (registered before config
 * tracking, or through an external provider) are not clear. The config is only
 * read when the flags pass.
 *
 * @param registry - Registry to read the agent's config from.
 * @param agentId - On-chain agent ID.
 * @param ofac - The agent's `ofac` flags from `getAgentCredentials`.
 * @returns True only for an enforced, passed screening.
 * @throws If a config read fails (treat as not clear, or fail the request).
 */
export async function isOfacClear(
  registry: Pick<TypedRegistryContract, "agentConfigId" | "configIds">,
  agentId: bigint,
  ofac: readonly boolean[] | null | undefined,
): Promise<boolean> {
  if (ofac?.[1] !== true || ofac[2] !== true) return false;
  const [configId, ...ofacConfigIds] = await Promise.all([
    registry.agentConfigId(agentId),
    ...OFAC_CONFIG_INDEXES.map((i) => registry.configIds(i)),
  ]);
  return configId !== ethers.ZeroHash && ofacConfigIds.includes(configId);
}
