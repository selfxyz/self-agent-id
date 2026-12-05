// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/** Tests for `isOfacClear` across the flag layouts Self Hub V2 reports per document type. */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isOfacClear } from "../ofac";

describe("isOfacClear", () => {
  // Layouts the hub stores when every OFAC check it runs has passed.
  it("accepts a passport with all three checks passed", () => {
    assert.equal(isOfacClear([true, true, true]), true);
  });

  it("accepts EU ID card / Aadhaar / KYC flags (no document-number check)", () => {
    assert.equal(isOfacClear([false, true, true]), true);
  });

  // Layouts that do not show a passed screening.
  it("rejects when only the document-number check is set", () => {
    assert.equal(isOfacClear([true, false, false]), false);
  });

  it("rejects when the name and date-of-birth check is not passed", () => {
    assert.equal(isOfacClear([true, false, true]), false);
    assert.equal(isOfacClear([false, false, true]), false);
  });

  it("rejects when the name and year-of-birth check is not passed", () => {
    assert.equal(isOfacClear([true, true, false]), false);
    assert.equal(isOfacClear([false, true, false]), false);
  });

  it("rejects all-false flags", () => {
    assert.equal(isOfacClear([false, false, false]), false);
  });

  it("rejects missing or short flag arrays", () => {
    assert.equal(isOfacClear(undefined), false);
    assert.equal(isOfacClear(null), false);
    assert.equal(isOfacClear([]), false);
    assert.equal(isOfacClear([true, true]), false);
  });
});
