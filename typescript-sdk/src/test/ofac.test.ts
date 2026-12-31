// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/** Tests for isOfacClear: hub flag layouts per document type, and the config the agent registered under. */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isOfacClear } from "../ofac";

/** Config ID the fake registry returns for an index. */
const configId = (index: number) => "0x" + String(index + 1).repeat(64);
const NO_CONFIG = "0x" + "0".repeat(64);

/**
 * Fake registry whose agent is registered under one config.
 *
 * @param agentConfig - Stored config ID of the agent.
 * @returns The two config getters.
 */
function registryWith(agentConfig: string) {
  return {
    agentConfigId: async () => agentConfig,
    configIds: async (index: bigint) => configId(Number(index)),
  };
}

const PASSED: [string, boolean[]][] = [
  ["passport", [true, true, true]],
  ["EU ID card / Aadhaar / KYC", [false, true, true]],
];
const NOT_PASSED: [string, boolean[] | undefined | null][] = [
  ["document-number check only", [true, false, false]],
  ["name and date-of-birth check not passed", [true, false, true]],
  ["name and year-of-birth check not passed", [true, true, false]],
  ["all false", [false, false, false]],
  ["too short", [true, true]],
  ["empty", []],
  ["undefined", undefined],
  ["null", null],
];

describe("isOfacClear", () => {
  for (const [label, ofac] of PASSED) {
    it(`accepts ${label} flags only under the OFAC configs 3-5`, async () => {
      for (let i = 0; i < 6; i++) {
        assert.equal(
          await isOfacClear(registryWith(configId(i)), 1n, ofac),
          i >= 3,
        );
      }
    });

    it(`rejects ${label} flags when the agent has no stored or a foreign config`, async () => {
      assert.equal(await isOfacClear(registryWith(NO_CONFIG), 1n, ofac), false);
      assert.equal(
        await isOfacClear(registryWith("0x" + "f".repeat(64)), 1n, ofac),
        false,
      );
    });
  }

  for (const [label, ofac] of NOT_PASSED) {
    it(`rejects ${label} flags even under an OFAC config`, async () => {
      assert.equal(
        await isOfacClear(registryWith(configId(4)), 1n, ofac),
        false,
      );
    });
  }

  it("does not match an unset config against an unset registry slot", async () => {
    const registry = {
      agentConfigId: async () => NO_CONFIG,
      configIds: async () => NO_CONFIG,
    };
    assert.equal(await isOfacClear(registry, 1n, [true, true, true]), false);
  });

  it("throws when the config cannot be read", async () => {
    const registry = {
      ...registryWith(configId(4)),
      agentConfigId: async () => {
        throw new Error("rpc down");
      },
    };
    await assert.rejects(
      isOfacClear(registry, 1n, [false, true, true]),
      /rpc down/,
    );
  });
});
