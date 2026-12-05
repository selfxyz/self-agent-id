// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/** Tests for `SelfAgentVerifier.create()` builder and `fromConfig()`. */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SelfAgentVerifier } from "../SelfAgentVerifier";

describe("SelfAgentVerifier chainable builder", () => {
  it("creates a verifier with .create().build()", () => {
    const v = SelfAgentVerifier.create().network("testnet").build();
    assert.ok(v);
    assert.ok(v.verify);
  });

  it("chains credential requirements", () => {
    const v = SelfAgentVerifier.create()
      .network("testnet")
      .requireAge(18)
      .requireOFAC()
      .requireNationality("US", "GB")
      .build();
    assert.ok(v);
  });

  it("chains security settings", () => {
    const v = SelfAgentVerifier.create()
      .network("testnet")
      .requireSelfProvider()
      .sybilLimit(3)
      .replayProtection()
      .maxAge(60_000)
      .cacheTtl(30_000)
      .build();
    assert.ok(v);
  });

  it("cacheTtl() accepts 0 and positive values", () => {
    const ttl = (v: SelfAgentVerifier) =>
      (v as unknown as { cacheTtlMs: number }).cacheTtlMs;
    const base = () => SelfAgentVerifier.create().network("testnet");
    assert.equal(ttl(base().build()), 10_000);
    assert.equal(ttl(base().cacheTtl(0).build()), 0);
    assert.equal(ttl(base().cacheTtl(2_500).build()), 2_500);
  });

  it("cacheTtl() rejects negative, NaN and non-finite values", () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => SelfAgentVerifier.create().cacheTtl(bad),
        (err: unknown) =>
          err instanceof RangeError && /cacheTtlMs must be/.test(err.message),
      );
    }
  });

  it("fromConfig() rejects an invalid cacheTtlMs", () => {
    assert.throws(
      () => SelfAgentVerifier.fromConfig({ cacheTtlMs: -5 }),
      RangeError,
    );
  });

  it("requireSelfProvider() defaults to true and accepts false", () => {
    const flag = (v: SelfAgentVerifier) =>
      (v as unknown as { requireSelfProvider: boolean }).requireSelfProvider;
    const base = () => SelfAgentVerifier.create().network("testnet");
    assert.equal(flag(base().build()), true);
    assert.equal(flag(base().requireSelfProvider().build()), true);
    assert.equal(flag(base().requireSelfProvider(false).build()), false);
    assert.equal(
      flag(base().requireSelfProvider(false).requireSelfProvider(true).build()),
      true,
    );
  });

  it("chains rate limiting", () => {
    const v = SelfAgentVerifier.create()
      .network("testnet")
      .rateLimit({ perMinute: 10 })
      .build();
    assert.ok(v);
  });

  it("fromConfig creates same verifier", () => {
    const v = SelfAgentVerifier.fromConfig({
      network: "testnet",
      requireAge: 18,
      requireOFAC: true,
      sybilLimit: 1,
      rateLimit: { perMinute: 10 },
    });
    assert.ok(v);
    assert.ok(v.verify);
  });

  it("includeCredentials is auto-enabled by requireAge", () => {
    const v = SelfAgentVerifier.create()
      .network("testnet")
      .requireAge(18)
      .build();
    assert.ok(v);
  });

  it("old constructor style still works", () => {
    const v = new SelfAgentVerifier({ network: "testnet" });
    assert.ok(v);
    assert.ok(v.verify);
  });

  it("default constructor still works", () => {
    const v = new SelfAgentVerifier();
    assert.ok(v);
  });
});
