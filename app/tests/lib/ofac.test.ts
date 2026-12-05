// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/** Tests for isOfacClear (lib/ofac) across the flag layouts Self Hub V2 reports per document type. */

import { describe, expect, it } from "vitest";
import { isOfacClear } from "@/lib/ofac";

describe("isOfacClear", () => {
  it.each([
    ["passport (all checks passed)", [true, true, true]],
    ["EU ID card (no document-number check)", [false, true, true]],
    ["Aadhaar (no document-number check)", [false, true, true]],
    ["KYC document (no document-number check)", [false, true, true]],
  ])("accepts %s", (_label, ofac) => {
    expect(isOfacClear(ofac)).toBe(true);
  });

  it.each([
    ["document-number check only", [true, false, false]],
    ["name and date-of-birth check not passed", [true, false, true]],
    ["name and year-of-birth check not passed", [false, true, false]],
    ["all false", [false, false, false]],
    ["too short", [true, true]],
    ["empty", []],
  ])("rejects %s", (_label, ofac) => {
    expect(isOfacClear(ofac)).toBe(false);
  });

  it("rejects missing flags", () => {
    expect(isOfacClear(undefined)).toBe(false);
    expect(isOfacClear(null)).toBe(false);
  });
});
