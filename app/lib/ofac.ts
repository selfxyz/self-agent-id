// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/**
 * Interprets the `bool[3] ofac` credential flags that Self Hub V2 reports and
 * the registry stores verbatim (mirrors `isOfacClear` in the SDK).
 *
 * Flag layout (`true` = that check found no sanctions match):
 * - `ofac[0]`: document (passport) number. Only computed for e-passports; the
 *   hub hard-codes it to `false` for EU ID cards, Aadhaar and KYC documents.
 * - `ofac[1]`: name and date of birth. Computed for every document type.
 * - `ofac[2]`: name and year of birth. Computed for every document type.
 *
 * With OFAC enabled the hub rejects any proof whose checks for that document
 * type are not all `true`, so a passport registered under an OFAC config always
 * stores `[true, true, true]` and the other document types `[false, true, true]`.
 */

/**
 * Whether stored credentials show a passed OFAC screening.
 *
 * Requires both name-based checks (`ofac[1]` and `ofac[2]`), which the hub runs
 * for every document type. `ofac[0]` is not consulted because it is always
 * `false` for non-passport documents, and the document type is not stored
 * on-chain, so requiring it would reject every ID card, Aadhaar and KYC holder.
 *
 * @param ofac - The `ofac` flags from `getAgentCredentials` (missing → `false`).
 * @returns True only when both name-based OFAC checks passed.
 */
export function isOfacClear(
  ofac: readonly boolean[] | null | undefined,
): boolean {
  return ofac?.[1] === true && ofac?.[2] === true;
}
