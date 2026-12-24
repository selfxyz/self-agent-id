// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/** Tests for SelfAgentVerifier.verify(), its caches, `auth()` middleware, `buildReauthUrl` and `verifyAgent`. */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ethers } from "ethers";
import {
  SelfAgentVerifier,
  buildReauthUrl,
  verifyAgent,
} from "../SelfAgentVerifier";
import { SelfAgent } from "../SelfAgent";
import {
  DEFAULT_CACHE_TTL_MS,
  HEADERS,
  REAUTH_BASE_URL,
  REGISTRY_ABI,
} from "../constants";
import { canonicalizeSigningUrl, computeSigningMessage } from "../signing";

// ---------------------------------------------------------------------------
// Test constants
// ---------------------------------------------------------------------------

const SELF_PROVIDER = "0x1111111111111111111111111111111111111111";
const TEST_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const FAKE_REGISTRY = "0x0000000000000000000000000000000000000001";
const FAKE_RPC = "http://localhost:8545";

// Derived from TEST_KEY
const TEST_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const TEST_AGENT_KEY = ethers.zeroPadValue(TEST_ADDRESS, 32);

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

/** Mock registry: a verified, fresh, Self-provided agent 1 by default; override any call. */
function createMockRegistry(
  overrides: Partial<{
    isVerifiedAgent: (key: string) => Promise<boolean>;
    getAgentId: (key: string) => Promise<bigint>;
    getHumanNullifier: (id: bigint) => Promise<bigint>;
    getAgentCountForHuman: (nullifier: bigint) => Promise<bigint>;
    getProofProvider: (id: bigint) => Promise<string>;
    selfProofProvider: () => Promise<string>;
    getAgentCredentials: (id: bigint) => Promise<any>;
    isProofFresh: (id: bigint) => Promise<boolean>;
    proofExpiresAt: (id: bigint) => Promise<bigint>;
    agentConfigId: (id: bigint) => Promise<string>;
  }> = {},
) {
  return {
    isVerifiedAgent: overrides.isVerifiedAgent ?? (async () => true),
    getAgentId: overrides.getAgentId ?? (async () => 1n),
    getHumanNullifier: overrides.getHumanNullifier ?? (async () => 123n),
    getAgentCountForHuman: overrides.getAgentCountForHuman ?? (async () => 1n),
    getProofProvider: overrides.getProofProvider ?? (async () => SELF_PROVIDER),
    selfProofProvider:
      overrides.selfProofProvider ?? (async () => SELF_PROVIDER),
    getAgentCredentials:
      overrides.getAgentCredentials ??
      (async () => ({
        issuingState: "US",
        name: ["Test"],
        idNumber: "",
        nationality: "US",
        dateOfBirth: "1990-01-01",
        gender: "M",
        expiryDate: "2030-01-01",
        olderThan: 30n,
        ofac: [true, true, true],
      })),
    isProofFresh: overrides.isProofFresh ?? (async () => true),
    proofExpiresAt: overrides.proofExpiresAt ?? (async () => 0n),
    // Config 4 (18+ with OFAC) by default.
    agentConfigId: overrides.agentConfigId ?? (async () => "0xconfig4"),
    configIds: async (index: bigint) => `0xconfig${index}`,
  };
}

/** Verifier with the mock registry swapped in (requireSelfProvider on). */
function createVerifierWithMock(
  config: Record<string, any> = {},
  registryOverrides: Record<string, any> = {},
): SelfAgentVerifier {
  const verifier = new SelfAgentVerifier({
    registryAddress: FAKE_REGISTRY,
    rpcUrl: FAKE_RPC,
    requireSelfProvider: true,
    ...config,
  });
  (verifier as any).registry = createMockRegistry(registryOverrides);
  return verifier;
}

/** SelfAgent for TEST_KEY against the fake registry. */
function createAgent(): SelfAgent {
  return new SelfAgent({
    privateKey: TEST_KEY,
    registryAddress: FAKE_REGISTRY,
    rpcUrl: FAKE_RPC,
  });
}

/** Sign a request with the test agent and verify it; overrides tamper with any field. */
async function signAndVerify(
  verifier: SelfAgentVerifier,
  overrides: Partial<{
    method: string;
    url: string;
    body: string | undefined;
    signature: string;
    timestamp: string;
  }> = {},
) {
  const agent = createAgent();
  const method = overrides.method ?? "POST";
  const url = overrides.url ?? "/api/test";
  const body = overrides.body !== undefined ? overrides.body : '{"data":true}';

  const headers = await agent.signRequest(method, url, body ?? undefined);

  return verifier.verify({
    signature: overrides.signature ?? headers[HEADERS.SIGNATURE],
    timestamp: overrides.timestamp ?? headers[HEADERS.TIMESTAMP],
    method,
    url,
    body: body ?? undefined,
  });
}

/** Verify params for a request signed by `key` (default TEST_KEY) at an explicit timestamp. */
async function signedParamsAt(
  timestampMs: number,
  url = "/api/test",
  key = TEST_KEY,
): Promise<{
  signature: string;
  timestamp: string;
  method: string;
  url: string;
  body: string;
}> {
  const timestamp = String(timestampMs);
  const body = '{"data":true}';
  const message = computeSigningMessage(
    timestamp,
    "POST",
    canonicalizeSigningUrl(url),
    body,
  );
  const signature = await new ethers.Wallet(key).signMessage(
    ethers.getBytes(message),
  );
  return { signature, timestamp, method: "POST", url, body };
}

/**
 * The three accepted encodings of one secp256k1 signature: 65 bytes with
 * v = 27/28, 65 bytes with v = 0/1, and 64-byte EIP-2098 compact.
 */
function signatureEncodings(signature: string): string[] {
  const sig = ethers.Signature.from(signature);
  const yParityByte = sig.yParity === 0 ? "00" : "01";
  return [
    sig.serialized,
    sig.r + sig.s.slice(2) + yParityByte,
    sig.compactSerialized,
  ];
}

/** Resolve after `ms` milliseconds. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SelfAgentVerifier", () => {
  // ── 1. Valid signature verification ──────────────────────────────────

  describe("valid signature verification", () => {
    it("accepts a correctly signed request from a verified agent", async () => {
      const verifier = createVerifierWithMock();
      const result = await signAndVerify(verifier);

      assert.equal(result.valid, true);
      assert.equal(result.agentAddress, TEST_ADDRESS);
      assert.equal(result.agentKey, TEST_AGENT_KEY);
      assert.equal(result.agentId, 1n);
      assert.equal(result.agentCount, 1n);
      assert.equal(result.nullifier, 123n);
      assert.equal(result.error, undefined);
    });
  });

  // ── 2. Reject expired timestamp ─────────────────────────────────────

  describe("timestamp validation", () => {
    it("rejects a timestamp older than maxAgeMs", async () => {
      const verifier = createVerifierWithMock();
      const tenMinutesAgo = (Date.now() - 10 * 60 * 1000).toString();

      const result = await signAndVerify(verifier, {
        timestamp: tenMinutesAgo,
      });

      assert.equal(result.valid, false);
      assert.equal(result.error, "Timestamp expired or invalid");
      assert.equal(result.agentAddress, ethers.ZeroAddress);
    });

    // ── 3. Reject future timestamp ──────────────────────────────────────

    it("rejects a timestamp in the future beyond maxAgeMs", async () => {
      const verifier = createVerifierWithMock();
      const tenMinutesFuture = (Date.now() + 10 * 60 * 1000).toString();

      const result = await signAndVerify(verifier, {
        timestamp: tenMinutesFuture,
      });

      assert.equal(result.valid, false);
      assert.equal(result.error, "Timestamp expired or invalid");
    });

    it("rejects a correctly signed timestamp beyond the 30 s future skew", async () => {
      const verifier = createVerifierWithMock();
      const params = await signedParamsAt(Date.now() + 2 * 60 * 1000);

      const result = await verifier.verify(params);

      assert.equal(result.valid, false);
      assert.equal(result.error, "Timestamp expired or invalid");
    });

    it("accepts a timestamp slightly ahead of the verifier's clock", async () => {
      const verifier = createVerifierWithMock();
      const params = await signedParamsAt(Date.now() + 10_000);

      const result = await verifier.verify(params);

      assert.equal(result.valid, true, result.error);
    });

    it("applies a configured maxClockSkewMs", async () => {
      const strict = createVerifierWithMock({ maxClockSkewMs: 1_000 });
      const lenient = SelfAgentVerifier.create()
        .registry(FAKE_REGISTRY)
        .rpc(FAKE_RPC)
        .maxClockSkew(60_000)
        .build();
      (lenient as any).registry = createMockRegistry();
      const params = await signedParamsAt(Date.now() + 45_000);

      const rejected = await strict.verify(params);
      assert.equal(rejected.valid, false);
      assert.equal(rejected.error, "Timestamp expired or invalid");

      const accepted = await lenient.verify(params);
      assert.equal(accepted.valid, true, accepted.error);
    });
  });

  // ── 4. Reject invalid signature ─────────────────────────────────────

  describe("signature validation", () => {
    it("rejects garbage signature data", async () => {
      const verifier = createVerifierWithMock();

      const result = await signAndVerify(verifier, {
        signature: "0xdeadbeef",
      });

      assert.equal(result.valid, false);
      assert.equal(result.error, "Invalid signature");
    });
  });

  // ── 5. Reject unverified agent ──────────────────────────────────────

  describe("on-chain verification", () => {
    it("rejects an agent not verified on-chain", async () => {
      const verifier = createVerifierWithMock(
        {},
        { isVerifiedAgent: async () => false },
      );

      const result = await signAndVerify(verifier);

      assert.equal(result.valid, false);
      assert.equal(result.error, "Agent not verified on-chain");
      assert.equal(result.agentAddress, TEST_ADDRESS);
      assert.equal(result.agentKey, TEST_AGENT_KEY);
    });
  });

  // ── 6. Reject provider mismatch ────────────────────────────────────

  describe("provider verification", () => {
    it("rejects when proof provider does not match selfProofProvider", async () => {
      const verifier = createVerifierWithMock(
        { requireSelfProvider: true },
        {
          getProofProvider: async () =>
            "0x2222222222222222222222222222222222222222",
        },
      );

      const result = await signAndVerify(verifier);

      assert.equal(result.valid, false);
      assert.match(result.error!, /proof provider mismatch/);
    });
  });

  // ── 7. Reject sybil cap exceeded ───────────────────────────────────

  describe("sybil resistance", () => {
    it("rejects when human has more agents than maxAgentsPerHuman", async () => {
      const verifier = createVerifierWithMock(
        { maxAgentsPerHuman: 3 },
        { getAgentCountForHuman: async () => 5n },
      );

      const result = await signAndVerify(verifier);

      assert.equal(result.valid, false);
      assert.match(result.error!, /5 agents.*max 3/);
    });

    // ── 8. Accept when sybil check disabled ─────────────────────────────

    it("accepts when maxAgentsPerHuman is 0 (disabled)", async () => {
      const verifier = createVerifierWithMock(
        { maxAgentsPerHuman: 0 },
        { getAgentCountForHuman: async () => 5n },
      );

      const result = await signAndVerify(verifier);

      assert.equal(result.valid, true);
      assert.equal(result.agentAddress, TEST_ADDRESS);
    });
  });

  // ── 9. Replay protection ───────────────────────────────────────────

  describe("replay protection", () => {
    it("rejects a replayed signature", async () => {
      const verifier = createVerifierWithMock();
      const agent = createAgent();
      const headers = await agent.signRequest(
        "POST",
        "/api/test",
        '{"data":true}',
      );
      const params = {
        signature: headers[HEADERS.SIGNATURE],
        timestamp: headers[HEADERS.TIMESTAMP],
        method: "POST",
        url: "/api/test",
        body: '{"data":true}',
      };

      const first = await verifier.verify(params);
      assert.equal(first.valid, true);

      const second = await verifier.verify(params);
      assert.equal(second.valid, false);
      assert.equal(second.error, "Replay detected");
    });

    // ── 10. Replay protection disabled ──────────────────────────────────

    it("allows duplicate signatures when replay protection is disabled", async () => {
      const verifier = createVerifierWithMock({
        enableReplayProtection: false,
      });
      const agent = createAgent();
      const headers = await agent.signRequest(
        "POST",
        "/api/test",
        '{"data":true}',
      );
      const params = {
        signature: headers[HEADERS.SIGNATURE],
        timestamp: headers[HEADERS.TIMESTAMP],
        method: "POST",
        url: "/api/test",
        body: '{"data":true}',
      };

      const first = await verifier.verify(params);
      assert.equal(first.valid, true);

      const second = await verifier.verify(params);
      assert.equal(second.valid, true);
    });

    // ── 11. Invalid signature doesn't poison replay cache ───────────────

    it("invalid signature does not poison the replay cache", async () => {
      const verifier = createVerifierWithMock();
      const agent = createAgent();
      const headers = await agent.signRequest(
        "POST",
        "/api/test",
        '{"data":true}',
      );

      // First: send a bad signature (should fail with "Invalid signature")
      const badResult = await verifier.verify({
        signature: "0xdeadbeef",
        timestamp: headers[HEADERS.TIMESTAMP],
        method: "POST",
        url: "/api/test",
        body: '{"data":true}',
      });
      assert.equal(badResult.valid, false);
      assert.equal(badResult.error, "Invalid signature");

      // Now: send the valid signature (should succeed, NOT "Replay detected")
      const goodResult = await verifier.verify({
        signature: headers[HEADERS.SIGNATURE],
        timestamp: headers[HEADERS.TIMESTAMP],
        method: "POST",
        url: "/api/test",
        body: '{"data":true}',
      });
      assert.equal(goodResult.valid, true);
      assert.equal(goodResult.error, undefined);
    });

    it("accepts one signature only once across its encodings", async () => {
      const verifier = createVerifierWithMock();
      const params = await signedParamsAt(Date.now());
      const encodings = signatureEncodings(params.signature);
      assert.equal(new Set(encodings).size, 3);

      const results = [];
      for (const signature of encodings) {
        results.push(await verifier.verify({ ...params, signature }));
      }

      assert.equal(results.filter((r) => r.valid).length, 1);
      assert.equal(results[0].valid, true);
      for (const r of results.slice(1)) {
        assert.equal(r.error, "Replay detected");
        assert.equal(r.agentAddress, TEST_ADDRESS);
      }
    });

    it("rejects a concurrent duplicate while the first is in flight", async () => {
      const verifier = createVerifierWithMock();
      const params = await signedParamsAt(Date.now());
      const [compact] = signatureEncodings(params.signature).slice(2);

      const results = await Promise.all([
        verifier.verify(params),
        verifier.verify({ ...params, signature: compact }),
      ]);

      assert.equal(results.filter((r) => r.valid).length, 1);
      assert.equal(
        results.filter((r) => r.error === "Replay detected").length,
        1,
      );
    });

    it("accepts only one of many concurrent identical requests", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const verifier = createVerifierWithMock(
        { cacheTtlMs: 0 },
        {
          isVerifiedAgent: async () => {
            await gate;
            return true;
          },
        },
      );
      const params = await signedParamsAt(Date.now());
      const encodings = signatureEncodings(params.signature);

      const pending = Promise.all(
        [...encodings, ...encodings].map((signature) =>
          verifier.verify({ ...params, signature }),
        ),
      );
      await sleep(0);
      assert.equal((verifier as any).pendingReplayKeys.size, 1);
      release();
      const results = await pending;

      assert.equal(results.filter((r) => r.valid).length, 1);
      assert.equal(
        results.filter((r) => r.error === "Replay detected").length,
        5,
      );
      assert.equal((verifier as any).replayCache.size, 1);
      assert.equal((verifier as any).pendingReplayKeys.size, 0);

      const later = await verifier.verify(params);
      assert.equal(later.error, "Replay detected");
    });

    it("lets a duplicate through after the in-flight request fails", async () => {
      let verified = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const verifier = createVerifierWithMock(
        { cacheTtlMs: 0 },
        {
          isVerifiedAgent: async () => {
            await gate;
            return verified;
          },
        },
      );
      const params = await signedParamsAt(Date.now());

      const first = verifier.verify(params);
      const duplicate = await verifier.verify(params);
      assert.equal(duplicate.error, "Replay detected");
      release();
      assert.equal((await first).error, "Agent not verified on-chain");
      assert.equal((verifier as any).pendingReplayKeys.size, 0);

      verified = true;
      const retry = await verifier.verify(params);
      assert.equal(retry.valid, true, retry.error);
    });

    it("does not let in-flight unregistered keys use cache capacity", async () => {
      const registeredKey = TEST_AGENT_KEY.toLowerCase();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const verifier = createVerifierWithMock(
        { cacheTtlMs: 0, replayCacheMaxEntries: 2 },
        {
          isVerifiedAgent: async (key: string) => {
            if (key.toLowerCase() === registeredKey) return true;
            await gate;
            return false;
          },
        },
      );
      const now = Date.now();
      const unregistered = await Promise.all(
        Array.from({ length: 10 }, () =>
          signedParamsAt(
            now,
            "/api/test",
            ethers.Wallet.createRandom().privateKey,
          ),
        ),
      );

      const inFlight = Promise.all(unregistered.map((p) => verifier.verify(p)));
      await sleep(0);
      assert.equal((verifier as any).pendingReplayKeys.size, 10);
      assert.equal((verifier as any).replayCache.size, 0);

      // A registered agent is accepted while the unregistered requests wait.
      const during = await verifier.verify(
        await signedParamsAt(now, "/api/during"),
      );
      assert.equal(during.valid, true, during.error);

      release();
      for (const r of await inFlight) {
        assert.equal(r.valid, false);
        assert.equal(r.error, "Agent not verified on-chain");
      }
      assert.equal((verifier as any).pendingReplayKeys.size, 0);
      assert.equal((verifier as any).replayCache.size, 1);
      assert.equal((verifier as any).replaySignerCounts.size, 1);

      // And after they settle.
      const after = await verifier.verify(
        await signedParamsAt(now, "/api/after"),
      );
      assert.equal(after.valid, true, after.error);
      assert.equal((verifier as any).replayCache.size, 2);
    });

    it("clearCache also clears in-flight replay keys", async () => {
      const verifier = createVerifierWithMock();
      (verifier as any).pendingReplayKeys.add("x");
      verifier.clearCache();
      assert.equal((verifier as any).pendingReplayKeys.size, 0);
    });

    it("keeps no entry for a request that fails a later check", async () => {
      let verified = false;
      const verifier = createVerifierWithMock(
        { cacheTtlMs: 0 },
        { isVerifiedAgent: async () => verified },
      );
      const params = await signedParamsAt(Date.now());

      const first = await verifier.verify(params);
      assert.equal(first.valid, false);
      assert.equal(first.error, "Agent not verified on-chain");

      verified = true;
      const second = await verifier.verify(params);
      assert.equal(second.valid, true, second.error);

      const third = await verifier.verify(params);
      assert.equal(third.error, "Replay detected");
    });

    it("keeps no entry for a request whose on-chain lookup throws", async () => {
      let failRpc = true;
      const verifier = createVerifierWithMock(
        { cacheTtlMs: 0 },
        {
          isVerifiedAgent: async () => {
            if (failRpc) throw new Error("rpc down");
            return true;
          },
        },
      );
      const params = await signedParamsAt(Date.now());

      await assert.rejects(verifier.verify(params), /rpc down/);

      failRpc = false;
      const retry = await verifier.verify(params);
      assert.equal(retry.valid, true, retry.error);
    });

    it("rejects new requests when the cache is full of live entries", async () => {
      const verifier = createVerifierWithMock({ replayCacheMaxEntries: 2 });
      const now = Date.now();
      const a = await signedParamsAt(now, "/api/a");
      const b = await signedParamsAt(now, "/api/b");
      const c = await signedParamsAt(now, "/api/c");

      assert.equal((await verifier.verify(a)).valid, true);
      assert.equal((await verifier.verify(b)).valid, true);

      const full = await verifier.verify(c);
      assert.equal(full.valid, false);
      assert.equal(full.error, "Replay cache full");

      // Live entries were kept: earlier requests are still rejected.
      for (const signature of signatureEncodings(a.signature)) {
        const again = await verifier.verify({ ...a, signature });
        assert.equal(again.valid, false);
        assert.equal(again.error, "Replay detected");
      }
      const againB = await verifier.verify(b);
      assert.equal(againB.error, "Replay detected");
    });

    it("prunes expired entries to make room", async () => {
      const verifier = createVerifierWithMock({
        replayCacheMaxEntries: 1,
        maxAgeMs: 1_000,
      });
      const old = await signedParamsAt(Date.now() - 950, "/api/old");
      assert.equal((await verifier.verify(old)).valid, true);

      await sleep(100);

      const fresh = await signedParamsAt(Date.now(), "/api/fresh");
      const result = await verifier.verify(fresh);
      assert.equal(result.valid, true, result.error);
    });

    it("fromConfig passes replayCacheMaxEntries through", async () => {
      const verifier = SelfAgentVerifier.fromConfig({
        registryAddress: FAKE_REGISTRY,
        rpcUrl: FAKE_RPC,
        replayCacheMaxEntries: 1,
      });
      (verifier as any).registry = createMockRegistry();
      const now = Date.now();

      const first = await verifier.verify(await signedParamsAt(now, "/api/a"));
      assert.equal(first.valid, true, first.error);
      const second = await verifier.verify(await signedParamsAt(now, "/api/b"));
      assert.equal(second.error, "Replay cache full");
    });
  });

  // ── 11b. Per-signer replay cache limit ──────────────────────────────
  describe("replay cache per-signer limit", () => {
    const OTHER_KEY =
      "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

    /** Number of live replay entries counted against TEST_KEY's signer. */
    function testSignerCount(verifier: SelfAgentVerifier): number | undefined {
      return (verifier as any).replaySignerCounts.get(
        `secp256k1:${TEST_ADDRESS.toLowerCase()}`,
      );
    }

    it("rejects a signer at its limit while other signers are still accepted", async () => {
      const verifier = createVerifierWithMock({
        replayCacheMaxEntries: 10,
        replayCacheMaxEntriesPerSigner: 2,
      });
      const now = Date.now();

      for (const path of ["/api/a", "/api/b"]) {
        const ok = await verifier.verify(await signedParamsAt(now, path));
        assert.equal(ok.valid, true, ok.error);
      }

      const limited = await verifier.verify(
        await signedParamsAt(now, "/api/c"),
      );
      assert.equal(limited.valid, false);
      assert.equal(limited.error, "Replay cache signer limit reached");
      assert.equal(limited.agentAddress, TEST_ADDRESS);

      // Nothing was evicted: the first signer's entries still block replays.
      const replay = await verifier.verify(await signedParamsAt(now, "/api/a"));
      assert.equal(replay.error, "Replay detected");

      const other = await verifier.verify(
        await signedParamsAt(now, "/api/c", OTHER_KEY),
      );
      assert.equal(other.valid, true, other.error);
      assert.equal((verifier as any).replayCache.size, 3);
    });

    it("accepts the signer again once its entries expire", async () => {
      const verifier = createVerifierWithMock({
        maxAgeMs: 1_000,
        replayCacheMaxEntriesPerSigner: 1,
      });
      const old = await signedParamsAt(Date.now() - 950, "/api/old");
      assert.equal((await verifier.verify(old)).valid, true);

      const blocked = await verifier.verify(
        await signedParamsAt(Date.now(), "/api/blocked"),
      );
      assert.equal(blocked.error, "Replay cache signer limit reached");

      await sleep(100);

      const fresh = await verifier.verify(
        await signedParamsAt(Date.now(), "/api/fresh"),
      );
      assert.equal(fresh.valid, true, fresh.error);
      assert.equal(testSignerCount(verifier), 1);
      assert.equal((verifier as any).replayCache.size, 1);
    });

    it("drops the count of a signer whose entries were all pruned", async () => {
      const verifier = createVerifierWithMock({
        maxAgeMs: 1_000,
        replayCacheMaxEntries: 1,
      });
      const old = await signedParamsAt(Date.now() - 950, "/api/old");
      assert.equal((await verifier.verify(old)).valid, true);
      assert.equal(testSignerCount(verifier), 1);

      await sleep(100);

      const other = await verifier.verify(
        await signedParamsAt(Date.now(), "/api/x", OTHER_KEY),
      );
      assert.equal(other.valid, true, other.error);
      assert.equal(testSignerCount(verifier), undefined);
      assert.equal((verifier as any).replaySignerCounts.size, 1);
    });

    it("does not count requests that fail verification", async () => {
      let verified = false;
      let failRpc = false;
      const verifier = createVerifierWithMock(
        { cacheTtlMs: 0, replayCacheMaxEntriesPerSigner: 1 },
        {
          isVerifiedAgent: async () => {
            if (failRpc) throw new Error("rpc down");
            return verified;
          },
        },
      );
      const now = Date.now();

      for (const path of ["/api/a", "/api/b", "/api/c"]) {
        const r = await verifier.verify(await signedParamsAt(now, path));
        assert.equal(r.error, "Agent not verified on-chain");
      }
      failRpc = true;
      await assert.rejects(
        verifier.verify(await signedParamsAt(now, "/api/d")),
        /rpc down/,
      );
      assert.equal(testSignerCount(verifier), undefined);
      assert.equal((verifier as any).replaySignerCounts.size, 0);

      failRpc = false;
      verified = true;
      const ok = await verifier.verify(await signedParamsAt(now, "/api/e"));
      assert.equal(ok.valid, true, ok.error);
      const limited = await verifier.verify(
        await signedParamsAt(now, "/api/f"),
      );
      assert.equal(limited.error, "Replay cache signer limit reached");
    });

    it("does not let concurrent requests from one signer exceed the limit", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const verifier = createVerifierWithMock(
        { replayCacheMaxEntriesPerSigner: 2 },
        {
          isVerifiedAgent: async () => {
            await gate;
            return true;
          },
        },
      );
      const now = Date.now();
      const params = await Promise.all(
        ["/a", "/b", "/c", "/d", "/e"].map((p) => signedParamsAt(now, p)),
      );

      const pending = Promise.all(params.map((p) => verifier.verify(p)));
      await sleep(0);
      // All five are in flight; none is recorded or counted until it passes.
      assert.equal((verifier as any).pendingReplayKeys.size, 5);
      assert.equal(testSignerCount(verifier), undefined);
      assert.equal((verifier as any).replayCache.size, 0);
      release();
      const results = await pending;

      assert.equal(results.filter((r) => r.valid).length, 2);
      assert.equal(
        results.filter((r) => r.error === "Replay cache signer limit reached")
          .length,
        3,
      );
      assert.equal(testSignerCount(verifier), 2);
    });

    it("builder replayCachePerSignerLimit sets the limit", async () => {
      const verifier = SelfAgentVerifier.create()
        .registry(FAKE_REGISTRY)
        .rpc(FAKE_RPC)
        .replayCachePerSignerLimit(1)
        .build();
      (verifier as any).registry = createMockRegistry();
      const now = Date.now();

      const first = await verifier.verify(await signedParamsAt(now, "/api/a"));
      assert.equal(first.valid, true, first.error);
      const second = await verifier.verify(await signedParamsAt(now, "/api/b"));
      assert.equal(second.error, "Replay cache signer limit reached");
    });

    it("fromConfig passes replayCacheMaxEntriesPerSigner through", async () => {
      const verifier = SelfAgentVerifier.fromConfig({
        registryAddress: FAKE_REGISTRY,
        rpcUrl: FAKE_RPC,
        replayCacheMaxEntriesPerSigner: 1,
      });
      (verifier as any).registry = createMockRegistry();
      const now = Date.now();

      const first = await verifier.verify(await signedParamsAt(now, "/api/a"));
      assert.equal(first.valid, true, first.error);
      const second = await verifier.verify(await signedParamsAt(now, "/api/b"));
      assert.equal(second.error, "Replay cache signer limit reached");
    });

    it("defaults to 1,000, or the total capacity when that is lower", () => {
      const base = { registryAddress: FAKE_REGISTRY, rpcUrl: FAKE_RPC };
      assert.equal(
        (new SelfAgentVerifier(base) as any).replayCacheMaxEntriesPerSigner,
        1_000,
      );
      assert.equal(
        (new SelfAgentVerifier({ ...base, replayCacheMaxEntries: 2 }) as any)
          .replayCacheMaxEntriesPerSigner,
        2,
      );
      assert.equal(
        (
          new SelfAgentVerifier({
            ...base,
            replayCacheMaxEntries: 5,
            replayCacheMaxEntriesPerSigner: 5,
          }) as any
        ).replayCacheMaxEntriesPerSigner,
        5,
      );
    });

    it("rejects an invalid per-signer limit with RangeError", () => {
      const base = { registryAddress: FAKE_REGISTRY, rpcUrl: FAKE_RPC };
      for (const n of [0, -1, 1.5, NaN, Infinity, 10_001]) {
        assert.throws(
          () =>
            new SelfAgentVerifier({
              ...base,
              replayCacheMaxEntriesPerSigner: n,
            }),
          RangeError,
          `limit ${n}`,
        );
      }
      assert.throws(
        () =>
          new SelfAgentVerifier({
            ...base,
            replayCacheMaxEntries: 10,
            replayCacheMaxEntriesPerSigner: 11,
          }),
        RangeError,
      );
      assert.throws(
        () =>
          SelfAgentVerifier.create()
            .registry(FAKE_REGISTRY)
            .rpc(FAKE_RPC)
            .replayCachePerSignerLimit(0)
            .build(),
        RangeError,
      );
      assert.throws(
        () =>
          SelfAgentVerifier.fromConfig({
            ...base,
            replayCacheMaxEntries: 100,
            replayCacheMaxEntriesPerSigner: 101,
          }),
        RangeError,
      );
    });
  });

  // ── 12–13. Rate limiting ───────────────────────────────────────────

  describe("rate limiting", () => {
    it("rejects when per-minute rate limit is exceeded", async () => {
      const verifier = createVerifierWithMock({
        rateLimitConfig: { perMinute: 2 },
        enableReplayProtection: false,
      });

      // First two requests should succeed
      const r1 = await signAndVerify(verifier);
      assert.equal(r1.valid, true);
      const r2 = await signAndVerify(verifier);
      assert.equal(r2.valid, true);

      // Third should be rate limited
      const r3 = await signAndVerify(verifier);
      assert.equal(r3.valid, false);
      assert.match(r3.error!, /Rate limit exceeded/);
    });

    it("returns retryAfterMs > 0 when rate limited", async () => {
      const verifier = createVerifierWithMock({
        rateLimitConfig: { perMinute: 1 },
        enableReplayProtection: false,
      });

      await signAndVerify(verifier);
      const limited = await signAndVerify(verifier);

      assert.equal(limited.valid, false);
      assert.equal(typeof limited.retryAfterMs, "number");
      assert.ok(limited.retryAfterMs! > 0, "retryAfterMs should be positive");
    });
  });

  // ── 14–18. Credential checks ──────────────────────────────────────

  describe("credential checks", () => {
    // ── 14. Minimum age rejected ──────────────────────────────────────

    it("rejects when agent does not meet minimum age", async () => {
      const verifier = createVerifierWithMock(
        { minimumAge: 18, includeCredentials: true },
        {
          getAgentCredentials: async () => ({
            issuingState: "US",
            name: ["Test"],
            idNumber: "",
            nationality: "US",
            dateOfBirth: "2010-01-01",
            gender: "M",
            expiryDate: "2030-01-01",
            olderThan: 16n,
            ofac: [true, true, true],
          }),
        },
      );

      const result = await signAndVerify(verifier);

      assert.equal(result.valid, false);
      assert.match(result.error!, /minimum age.*required: 18.*got: 16/);
      assert.ok(
        result.credentials,
        "should include credentials in error result",
      );
    });

    // ── 15. Age passes ────────────────────────────────────────────────

    it("accepts when agent meets minimum age", async () => {
      const verifier = createVerifierWithMock(
        { minimumAge: 18, includeCredentials: true },
        {
          getAgentCredentials: async () => ({
            issuingState: "US",
            name: ["Test"],
            idNumber: "",
            nationality: "US",
            dateOfBirth: "2000-01-01",
            gender: "M",
            expiryDate: "2030-01-01",
            olderThan: 21n,
            ofac: [true, true, true],
          }),
        },
      );

      const result = await signAndVerify(verifier);

      assert.equal(result.valid, true);
    });

    // ── 16. OFAC required but not passed ──────────────────────────────

    it("rejects when OFAC required but not passed", async () => {
      const verifier = createVerifierWithMock(
        { requireOFACPassed: true, includeCredentials: true },
        {
          getAgentCredentials: async () => ({
            issuingState: "US",
            name: ["Test"],
            idNumber: "",
            nationality: "US",
            dateOfBirth: "1990-01-01",
            gender: "M",
            expiryDate: "2030-01-01",
            olderThan: 30n,
            ofac: [false, false, false],
          }),
        },
      );

      const result = await signAndVerify(verifier);

      assert.equal(result.valid, false);
      assert.match(result.error!, /OFAC/);
    });

    // ── 16b. OFAC required: flag layouts per document type ─────────────

    for (const [label, ofac, expected] of [
      ["passport", [true, true, true], true],
      ["EU ID card", [false, true, true], true],
      ["Aadhaar", [false, true, true], true],
      ["KYC document", [false, true, true], true],
      ["document-number check only", [true, false, false], false],
      ["name and year-of-birth check failed", [false, true, false], false],
    ] as const) {
      it(`OFAC required: ${expected ? "accepts" : "rejects"} ${label} flags`, async () => {
        const verifier = createVerifierWithMock(
          { requireOFACPassed: true, includeCredentials: true },
          {
            getAgentCredentials: async () => ({
              issuingState: "US",
              name: ["Test"],
              idNumber: "",
              nationality: "US",
              dateOfBirth: "1990-01-01",
              gender: "M",
              expiryDate: "2030-01-01",
              olderThan: 30n,
              ofac: [...ofac],
            }),
          },
        );

        const result = await signAndVerify(verifier);

        assert.equal(result.valid, expected);
        assert.equal(result.ofacClear, expected);
        if (!expected) assert.match(result.error!, /OFAC/);
      });
    }

    it("OFAC required: rejects passing name checks from a config that does not enforce OFAC", async () => {
      // A passport whose number is on the list stores the same flags as a
      // clean ID card; only the config tells them apart.
      const credentials = {
        issuingState: "US",
        name: ["Test"],
        idNumber: "",
        nationality: "US",
        dateOfBirth: "1990-01-01",
        gender: "M",
        expiryDate: "2030-01-01",
        olderThan: 30n,
        ofac: [false, true, true],
      };
      const overrides = {
        getAgentCredentials: async () => credentials,
        agentConfigId: async () => "0xconfig0",
      };

      const required = await signAndVerify(
        createVerifierWithMock({ requireOFACPassed: true }, overrides),
      );
      assert.equal(required.valid, false);
      assert.match(required.error!, /did not pass OFAC/);

      const informational = await signAndVerify(
        createVerifierWithMock({ includeCredentials: true }, overrides),
      );
      assert.equal(informational.valid, true);
      assert.equal(informational.ofacClear, false);
    });

    it("fails closed only when OFAC is required if the config cannot be read", async () => {
      const overrides = {
        agentConfigId: async () => {
          throw new Error("network timeout");
        },
      };

      const required = await signAndVerify(
        createVerifierWithMock({ requireOFACPassed: true }, overrides),
      );
      assert.equal(required.valid, false);
      assert.equal(required.error, "Agent OFAC screening status unavailable");

      const informational = await signAndVerify(
        createVerifierWithMock({ includeCredentials: true }, overrides),
      );
      assert.equal(informational.valid, true);
      assert.equal(informational.ofacClear, undefined);
    });

    // ── 17. Nationality not in allowed list ───────────────────────────

    it("rejects when nationality is not in the allowed list", async () => {
      const verifier = createVerifierWithMock(
        { allowedNationalities: ["US", "GB"], includeCredentials: true },
        {
          getAgentCredentials: async () => ({
            issuingState: "FR",
            name: ["Test"],
            idNumber: "",
            nationality: "FR",
            dateOfBirth: "1990-01-01",
            gender: "M",
            expiryDate: "2030-01-01",
            olderThan: 30n,
            ofac: [true, true, true],
          }),
        },
      );

      const result = await signAndVerify(verifier);

      assert.equal(result.valid, false);
      assert.match(result.error!, /Nationality "FR" not in allowed list/);
    });

    // ── 18. Nationality passes ────────────────────────────────────────

    it("accepts when nationality is in the allowed list", async () => {
      const verifier = createVerifierWithMock(
        { allowedNationalities: ["US", "GB"], includeCredentials: true },
        {
          getAgentCredentials: async () => ({
            issuingState: "US",
            name: ["Test"],
            idNumber: "",
            nationality: "US",
            dateOfBirth: "1990-01-01",
            gender: "M",
            expiryDate: "2030-01-01",
            olderThan: 30n,
            ofac: [true, true, true],
          }),
        },
      );

      const result = await signAndVerify(verifier);

      assert.equal(result.valid, true);
    });
  });

  // ── Credential read failures ──────────────────────────────────────

  describe("credentials unavailable", () => {
    const POLICIES: Array<[string, Record<string, unknown>]> = [
      ["minimum age", { minimumAge: 18 }],
      ["OFAC", { requireOFACPassed: true }],
      ["allowed nationalities", { allowedNationalities: ["US"] }],
    ];
    const FAILING_READS: Array<[string, () => Promise<unknown>]> = [
      [
        "throws",
        async () => {
          throw new Error("network timeout");
        },
      ],
      ["returns null", async () => null],
      ["returns undefined", async () => undefined],
    ];

    for (const [policyName, policy] of POLICIES) {
      for (const [readName, read] of FAILING_READS) {
        it(`fails closed with ${policyName} policy when the credentials read ${readName}`, async () => {
          const verifier = createVerifierWithMock(policy, {
            getAgentCredentials: read,
          });

          const result = await signAndVerify(verifier);

          assert.equal(result.valid, false);
          assert.equal(result.error, "Agent credentials unavailable");
          assert.equal(result.credentials, undefined);
          assert.equal(result.agentAddress, TEST_ADDRESS);
        });
      }
    }

    it("enforces a credential policy without an explicit includeCredentials", async () => {
      const verifier = createVerifierWithMock(
        { minimumAge: 18 },
        {
          getAgentCredentials: async () => ({
            issuingState: "US",
            name: ["Test"],
            idNumber: "",
            nationality: "US",
            dateOfBirth: "2010-01-01",
            gender: "M",
            expiryDate: "2030-01-01",
            olderThan: 16n,
            ofac: [true, false, false],
          }),
        },
      );

      const result = await signAndVerify(verifier);

      assert.equal(result.valid, false);
      assert.match(result.error!, /minimum age/);
    });

    it("does not require credentials when no credential policy is configured", async () => {
      for (const [, read] of FAILING_READS) {
        const verifier = createVerifierWithMock(
          { includeCredentials: true },
          { getAgentCredentials: read },
        );

        const result = await signAndVerify(verifier);

        assert.equal(result.valid, true);
        assert.equal(result.credentials, undefined);
      }
    });

    it("treats a minimum age of 0 as no credential policy", async () => {
      const verifier = createVerifierWithMock(
        { minimumAge: 0 },
        {
          getAgentCredentials: async () => {
            throw new Error("network timeout");
          },
        },
      );

      const result = await signAndVerify(verifier);

      assert.equal(result.valid, true);
    });

    it("rejects a cached status when the credentials read fails, and recovers after", async () => {
      let statusReads = 0;
      let credentialsAvailable = true;
      const verifier = createVerifierWithMock(
        {
          minimumAge: 18,
          enableReplayProtection: false,
          cacheTtlMs: 60_000,
        },
        {
          isVerifiedAgent: async () => {
            statusReads++;
            return true;
          },
          getAgentCredentials: async () => {
            if (!credentialsAvailable) throw new Error("network timeout");
            return {
              issuingState: "US",
              name: ["Test"],
              idNumber: "",
              nationality: "US",
              dateOfBirth: "1990-01-01",
              gender: "M",
              expiryDate: "2030-01-01",
              olderThan: 30n,
              ofac: [true, false, false],
            };
          },
        },
      );

      const first = await signAndVerify(verifier);
      assert.equal(first.valid, true);

      credentialsAvailable = false;
      const second = await signAndVerify(verifier);
      assert.equal(statusReads, 1, "second call should use the status cache");
      assert.equal(second.valid, false);
      assert.equal(second.error, "Agent credentials unavailable");

      credentialsAvailable = true;
      const third = await signAndVerify(verifier);
      assert.equal(third.valid, true, "a failed read is not cached");
    });
  });

  // ── 19–20. Cache behavior ─────────────────────────────────────────

  describe("on-chain status cache", () => {
    it("second verify uses cache and does not call registry again", async () => {
      let callCount = 0;
      const verifier = createVerifierWithMock(
        { enableReplayProtection: false, cacheTtlMs: 60_000 },
        {
          isVerifiedAgent: async () => {
            callCount++;
            return true;
          },
        },
      );

      await signAndVerify(verifier);
      assert.equal(callCount, 1, "first call should hit the registry");

      await signAndVerify(verifier);
      assert.equal(callCount, 1, "second call should use cache");
    });

    // ── 20. clearCache resets state ─────────────────────────────────────

    it("clearCache causes the registry to be called again", async () => {
      let callCount = 0;
      const verifier = createVerifierWithMock(
        { enableReplayProtection: false, cacheTtlMs: 60_000 },
        {
          isVerifiedAgent: async () => {
            callCount++;
            return true;
          },
        },
      );

      await signAndVerify(verifier);
      assert.equal(callCount, 1);

      verifier.clearCache();

      await signAndVerify(verifier);
      assert.equal(
        callCount,
        2,
        "after clearCache, registry should be called again",
      );
    });

    it("defaults to a 10 second TTL", () => {
      assert.equal(DEFAULT_CACHE_TTL_MS, 10_000);
      const verifier = createVerifierWithMock();
      assert.equal(
        (verifier as unknown as { cacheTtlMs: number }).cacheTtlMs,
        10_000,
      );
    });

    it("re-reads the registry once a cached entry is older than the TTL", async (t) => {
      let now = 1_700_000_000_000;
      t.mock.method(Date, "now", () => now);
      let statusReads = 0;
      let providerReads = 0;
      const verifier = createVerifierWithMock(
        { enableReplayProtection: false, cacheTtlMs: 5_000 },
        {
          isVerifiedAgent: async () => {
            statusReads++;
            return true;
          },
          selfProofProvider: async () => {
            providerReads++;
            return SELF_PROVIDER;
          },
        },
      );

      await signAndVerify(verifier);
      assert.equal(statusReads, 1);
      assert.equal(providerReads, 1);

      now += 4_999;
      await signAndVerify(verifier);
      assert.equal(statusReads, 1, "entry is still fresh within the TTL");
      assert.equal(providerReads, 1, "provider is still fresh within the TTL");

      now += 1;
      await signAndVerify(verifier);
      assert.equal(statusReads, 2, "entry expires at the TTL");
      assert.equal(providerReads, 2, "provider expires with the same TTL");
    });

    it("picks up a deregistered agent once the default TTL elapses", async (t) => {
      let now = 1_700_000_000_000;
      t.mock.method(Date, "now", () => now);
      let registered = true;
      const verifier = createVerifierWithMock(
        { enableReplayProtection: false },
        { isVerifiedAgent: async () => registered },
      );

      assert.equal((await signAndVerify(verifier)).valid, true);

      registered = false;
      now += 10_000;
      const result = await signAndVerify(verifier);
      assert.equal(result.valid, false);
      assert.equal(result.error, "Agent not verified on-chain");
    });

    it("picks up a Self provider change once the TTL elapses", async (t) => {
      let now = 1_700_000_000_000;
      t.mock.method(Date, "now", () => now);
      let selfProvider = SELF_PROVIDER;
      const verifier = createVerifierWithMock(
        { enableReplayProtection: false, cacheTtlMs: 1_000 },
        { selfProofProvider: async () => selfProvider },
      );

      assert.equal((await signAndVerify(verifier)).valid, true);

      selfProvider = "0x2222222222222222222222222222222222222222";
      now += 1_000;
      assert.equal((await signAndVerify(verifier)).valid, false);
    });

    it("cacheTtlMs 0 reads the registry on every verify and stores nothing", async () => {
      let statusReads = 0;
      let providerReads = 0;
      let registered = true;
      const verifier = createVerifierWithMock(
        { enableReplayProtection: false, cacheTtlMs: 0 },
        {
          isVerifiedAgent: async () => {
            statusReads++;
            return registered;
          },
          selfProofProvider: async () => {
            providerReads++;
            return SELF_PROVIDER;
          },
        },
      );

      assert.equal((await signAndVerify(verifier)).valid, true);
      assert.equal((await signAndVerify(verifier)).valid, true);
      assert.equal(statusReads, 2);
      assert.equal(providerReads, 2);

      const internals = verifier as unknown as {
        cache: Map<string, unknown>;
        selfProviderCache: unknown;
      };
      assert.equal(internals.cache.size, 0);
      assert.equal(internals.selfProviderCache, null);

      registered = false;
      assert.equal((await signAndVerify(verifier)).valid, false);
      assert.equal(statusReads, 3);
    });

    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      it(`rejects cacheTtlMs ${String(bad)} at construction`, () => {
        assert.throws(
          () => new SelfAgentVerifier({ cacheTtlMs: bad }),
          (err: unknown) =>
            err instanceof RangeError && /cacheTtlMs must be/.test(err.message),
        );
      });
    }
  });

  // ── 21. Provider RPC error fails closed ────────────────────────────

  describe("RPC error handling", () => {
    it("fails closed when selfProofProvider() throws an RPC error", async () => {
      const verifier = createVerifierWithMock(
        { requireSelfProvider: true },
        {
          selfProofProvider: async () => {
            throw new Error("network timeout");
          },
        },
      );

      const result = await signAndVerify(verifier);

      assert.equal(result.valid, false);
      assert.equal(result.error, "Unable to verify proof provider — RPC error");
      assert.equal(result.agentAddress, TEST_ADDRESS);
    });
  });

  // ── Proof freshness ───────────────────────────────────────────────

  describe("proof freshness", () => {
    it("rejects when isProofFresh returns false", async () => {
      const verifier = createVerifierWithMock(
        {},
        { isProofFresh: async () => false },
      );

      const result = await signAndVerify(verifier);

      assert.equal(result.valid, false);
      assert.match(result.error!, /proof has expired/i);
    });
  });

  // ── 22–24. Express middleware auth() ───────────────────────────────

  describe("auth() Express middleware", () => {
    // ── 22. Middleware success ─────────────────────────────────────────

    it("populates req.agent on successful verification", async () => {
      const verifier = createVerifierWithMock();
      const middleware = verifier.auth();

      const agent = createAgent();
      const headers = await agent.signRequest(
        "POST",
        "/api/test",
        '{"data":true}',
      );

      const req: any = {
        headers: {
          [HEADERS.SIGNATURE]: headers[HEADERS.SIGNATURE],
          [HEADERS.TIMESTAMP]: headers[HEADERS.TIMESTAMP],
        },
        method: "POST",
        originalUrl: "/api/test",
        rawBody: Buffer.from('{"data":true}'),
        body: { data: true },
      };

      let statusCode: number | undefined;
      let _jsonBody: any;
      let nextCalled = false;

      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          _jsonBody = body;
        },
      };

      const next = () => {
        nextCalled = true;
      };

      await middleware(req, res, next);

      assert.equal(nextCalled, true, "next() should have been called");
      assert.ok(req.agent, "req.agent should be populated");
      assert.equal(req.agent.address, TEST_ADDRESS);
      assert.equal(req.agent.agentKey, TEST_AGENT_KEY);
      assert.equal(req.agent.agentId, 1n);
      assert.equal(req.agent.nullifier, 123n);
      assert.equal(statusCode, undefined, "should not set status on success");
    });

    // ── 23. Middleware missing headers ─────────────────────────────────

    it("returns 401 when signature headers are missing", async () => {
      const verifier = createVerifierWithMock();
      const middleware = verifier.auth();

      const req: any = {
        headers: {},
        method: "GET",
        originalUrl: "/api/test",
      };

      let statusCode: number | undefined;
      let jsonBody: any;
      let nextCalled = false;

      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonBody = body;
        },
      };

      const next = () => {
        nextCalled = true;
      };

      await middleware(req, res, next);

      assert.equal(nextCalled, false, "next() should not be called");
      assert.equal(statusCode, 401);
      assert.match(jsonBody.error, /Missing agent authentication headers/);
    });

    it("treats a body-parser placeholder `{}` as no body", async () => {
      const verifier = createVerifierWithMock();
      const middleware = verifier.auth();
      const headers = await createAgent().signRequest("GET", "/api/test");

      // Express 4's body-parser sets req.body = {} even for bodyless requests.
      const req: any = {
        headers: {
          [HEADERS.SIGNATURE]: headers[HEADERS.SIGNATURE],
          [HEADERS.TIMESTAMP]: headers[HEADERS.TIMESTAMP],
        },
        method: "GET",
        originalUrl: "/api/test",
        body: {},
      };
      let nextCalled = false;
      const res: any = {
        status() {
          return this;
        },
        json() {},
      };
      await middleware(req, res, () => {
        nextCalled = true;
      });
      assert.equal(nextCalled, true);
    });

    it("refuses to re-serialise a parsed body when the raw body is missing", async () => {
      const verifier = createVerifierWithMock();
      const middleware = verifier.auth();
      const headers = await createAgent().signRequest(
        "POST",
        "/api/test",
        '{"data":true}',
      );

      const req: any = {
        headers: {
          [HEADERS.SIGNATURE]: headers[HEADERS.SIGNATURE],
          [HEADERS.TIMESTAMP]: headers[HEADERS.TIMESTAMP],
          "content-length": "13",
        },
        method: "POST",
        originalUrl: "/api/test",
        body: { data: true },
      };
      let statusCode: number | undefined;
      let jsonBody: any;
      let nextCalled = false;
      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonBody = body;
        },
      };
      const realError = console.error;
      let logged = "";
      console.error = (msg: string) => {
        logged = msg;
      };
      try {
        await middleware(req, res, () => {
          nextCalled = true;
        });
      } finally {
        console.error = realError;
      }
      assert.equal(nextCalled, false);
      assert.equal(statusCode, 500);
      assert.match(jsonBody.error, /Raw request body unavailable/);
      assert.match(logged, /rawBody/);
    });

    it("responds 503 (and logs) instead of hanging when verify() throws", async () => {
      const verifier = createVerifierWithMock(
        {},
        {
          isVerifiedAgent: async () => {
            throw new Error("RPC down");
          },
        },
      );
      const middleware = verifier.auth();
      const headers = await createAgent().signRequest("GET", "/api/test");
      const req: any = {
        headers: {
          [HEADERS.SIGNATURE]: headers[HEADERS.SIGNATURE],
          [HEADERS.TIMESTAMP]: headers[HEADERS.TIMESTAMP],
        },
        method: "GET",
        originalUrl: "/api/test",
      };
      let statusCode: number | undefined;
      let jsonBody: any;
      let nextCalled = false;
      const res: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonBody = body;
        },
      };
      const realError = console.error;
      let logged: unknown[] = [];
      console.error = (...args: unknown[]) => {
        logged = args;
      };
      try {
        // Must resolve (not reject) so Express 4 never leaves the request hanging.
        await middleware(req, res, () => {
          nextCalled = true;
        });
      } finally {
        console.error = realError;
      }
      assert.equal(nextCalled, false);
      assert.equal(statusCode, 503);
      assert.equal(typeof jsonBody.error, "string");
      assert.ok(
        logged.some((a) => a instanceof Error && a.message === "RPC down"),
      );
    });

    // ── 24. Middleware rate limited ────────────────────────────────────

    it("returns 429 with retryAfterMs when rate limited", async () => {
      const verifier = createVerifierWithMock({
        rateLimitConfig: { perMinute: 1 },
        enableReplayProtection: false,
      });
      const middleware = verifier.auth();

      const agent = createAgent();

      // Build request helper
      async function buildReq() {
        const headers = await agent.signRequest(
          "POST",
          "/api/test",
          '{"data":true}',
        );
        return {
          headers: {
            [HEADERS.SIGNATURE]: headers[HEADERS.SIGNATURE],
            [HEADERS.TIMESTAMP]: headers[HEADERS.TIMESTAMP],
          },
          method: "POST",
          originalUrl: "/api/test",
          rawBody: '{"data":true}',
          body: { data: true },
        } as any;
      }

      // First request — allowed
      let nextCalled = false;
      const res1: any = {
        status() {
          return this;
        },
        json() {},
      };
      await middleware(await buildReq(), res1, () => {
        nextCalled = true;
      });
      assert.equal(nextCalled, true, "first request should pass");

      // Second request — rate limited
      let statusCode: number | undefined;
      let jsonBody: any;
      const res2: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonBody = body;
        },
      };

      let nextCalled2 = false;
      await middleware(await buildReq(), res2, () => {
        nextCalled2 = true;
      });

      assert.equal(
        nextCalled2,
        false,
        "rate-limited request should not call next",
      );
      assert.equal(statusCode, 429);
      assert.ok(jsonBody.retryAfterMs > 0, "retryAfterMs should be positive");
      assert.match(jsonBody.error, /Rate limit exceeded/);
    });
  });
});

// ---------------------------------------------------------------------------
// buildReauthUrl — the clickable proof-renewal URL handed to expired agents
// ---------------------------------------------------------------------------

describe("buildReauthUrl", () => {
  const OPTIONS = {
    chainId: 42220,
    registryAddress: "0xaC3DF9ABf80d0F5c020C06B04Cced27763355944",
  };

  it("targets the live GET /api/agent/refresh endpoint, not the removed /reauth page", () => {
    const url = buildReauthUrl(7n, OPTIONS);
    const parsed = new URL(url);

    assert.equal(parsed.pathname, "/api/agent/refresh");
    // Regression guard against the old dead-page pointer.
    assert.doesNotMatch(parsed.pathname, /\/reauth$/);
  });

  it("defaults to the agent-api.self.xyz host", () => {
    const url = buildReauthUrl(7n, OPTIONS);
    assert.ok(
      url.startsWith(`${REAUTH_BASE_URL}/api/agent/refresh`),
      `expected URL to start with ${REAUTH_BASE_URL}/api/agent/refresh, got ${url}`,
    );
    assert.equal(new URL(url).origin, "https://agent-api.self.xyz");
  });

  it("encodes agentId, chainId, and registry as query params", () => {
    const params = new URL(buildReauthUrl(123n, OPTIONS)).searchParams;
    assert.equal(params.get("agentId"), "123");
    assert.equal(params.get("chainId"), "42220");
    assert.equal(params.get("registry"), OPTIONS.registryAddress);
  });

  it("honors a custom reauthBaseUrl override (self-hosted API front)", () => {
    const url = buildReauthUrl(1n, {
      ...OPTIONS,
      reauthBaseUrl: "https://api.example.com",
    });
    assert.equal(new URL(url).origin, "https://api.example.com");
    assert.equal(new URL(url).pathname, "/api/agent/refresh");
  });

  it("renders a bigint agentId without scientific notation or the 'n' suffix", () => {
    const big = 90071992547409910n; // > Number.MAX_SAFE_INTEGER
    const params = new URL(buildReauthUrl(big, OPTIONS)).searchParams;
    assert.equal(params.get("agentId"), "90071992547409910");
  });
});

// ---------------------------------------------------------------------------
// verifyAgent — standalone check against a local fake JSON-RPC node
// ---------------------------------------------------------------------------

describe("verifyAgent", () => {
  const iface = new ethers.Interface(REGISTRY_ABI);
  const REGISTRY = "0xaC3DF9ABf80d0F5c020C06B04Cced27763355944";
  const KEY = "0x" + "11".repeat(32);
  const nowSecs = () => BigInt(Math.floor(Date.now() / 1000));

  /** Values the fake registry returns for agent 7. */
  let chain: { hasProof: boolean; fresh: boolean; expiresAt: bigint };
  let server: Server;
  let rpcUrl: string;

  /**
   * Answer one JSON-RPC call: chain ID, or an eth_call decoded against the registry ABI.
   *
   * @param call - The JSON-RPC request.
   * @returns The JSON-RPC response.
   */
  function answer(call: { id: number; method: string; params: any[] }) {
    if (call.method === "eth_chainId") {
      return { jsonrpc: "2.0", id: call.id, result: "0xa4ec" };
    }
    if (call.method !== "eth_call") {
      return {
        jsonrpc: "2.0",
        id: call.id,
        error: { code: -32601, message: "unsupported" },
      };
    }
    const fn = iface.parseTransaction({ data: call.params[0].data })!;
    const values: Record<string, unknown[]> = {
      getAgentId: [7n],
      hasHumanProof: [chain.hasProof],
      isProofFresh: [chain.fresh],
      proofExpiresAt: [chain.expiresAt],
    };
    return {
      jsonrpc: "2.0",
      id: call.id,
      result: iface.encodeFunctionResult(fn.name, values[fn.name]),
    };
  }

  before(async () => {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw);
        const out = Array.isArray(body) ? body.map(answer) : answer(body);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(out));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.close();
  });

  const run = () =>
    verifyAgent(KEY, { chainId: 42220, registryAddress: REGISTRY }, rpcUrl);

  it("uses the registry's isProofFresh, not the local clock", async () => {
    // The local clock says the proof is valid for a year; the registry says stale.
    chain = {
      hasProof: true,
      fresh: false,
      expiresAt: nowSecs() + 31_536_000n,
    };
    const stale = await run();
    assert.equal(stale.verified, false);
    assert.equal(stale.verified === false && stale.reason, "PROOF_EXPIRED");

    // The local clock says expired; the registry (block time) says fresh.
    chain = { hasProof: true, fresh: true, expiresAt: nowSecs() - 60n };
    const fresh = await run();
    assert.equal(fresh.verified, true);
    assert.equal(fresh.verified && fresh.agentId, 7n);
  });

  it("treats an unset expiry (0) as not verified, matching the registry", async () => {
    chain = { hasProof: true, fresh: false, expiresAt: 0n };
    const result = await run();
    assert.equal(result.verified, false);
    if (!result.verified && result.reason === "PROOF_EXPIRED") {
      assert.equal(result.expiredAt.getTime(), 0);
      assert.match(result.reauthUrl, /agentId=7/);
    } else {
      assert.fail("expected PROOF_EXPIRED");
    }
  });

  it("accepts { network } and derives the registry and chain ID", async () => {
    chain = { hasProof: true, fresh: false, expiresAt: 0n };
    const result = await verifyAgent(KEY, { network: "testnet" }, rpcUrl);
    assert.equal(result.verified, false);
    if (!result.verified && result.reason === "PROOF_EXPIRED") {
      assert.match(result.reauthUrl, /chainId=11142220/);
      assert.match(
        result.reauthUrl,
        /registry=0x043DaCac8b0771DD5b444bCC88f2f8BBDBEdd379/,
      );
    } else {
      assert.fail("expected PROOF_EXPIRED");
    }
  });

  it("reports NO_HUMAN_PROOF before checking freshness", async () => {
    chain = { hasProof: false, fresh: false, expiresAt: 0n };
    assert.deepEqual(await run(), {
      verified: false,
      reason: "NO_HUMAN_PROOF",
    });
  });
});
