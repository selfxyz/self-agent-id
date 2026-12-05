// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/** Tests for registration helpers: config index, challenge signing and userData encoders. */

import { describe, it } from "node:test";
import assert from "node:assert";
import { ethers } from "ethers";
import {
  getRegistrationConfigIndex,
  computeRegistrationChallengeHash,
  signRegistrationChallenge,
  buildSimpleRegisterUserDataAscii,
  buildSimpleDeregisterUserDataAscii,
  buildAdvancedRegisterUserDataAscii,
  buildAdvancedDeregisterUserDataAscii,
  buildWalletFreeRegisterUserDataAscii,
  buildSimpleRegisterUserDataBinary,
  buildSimpleDeregisterUserDataBinary,
  buildAdvancedRegisterUserDataBinary,
  buildAdvancedDeregisterUserDataBinary,
  buildWalletFreeRegisterUserDataBinary,
} from "../registration";

const HUMAN = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const REGISTRY = "0x043DaCac8b0771DD5b444bCC88f2f8BBDBEdd379";
const CHAIN_ID = 11142220;
const PINNED_CHALLENGE_V2 =
  "0xefdab4658b0f17d66215725288ab23faf125753eb48a3e934f6a8edfce2d9393";
const AGENT_PK =
  "0x59c6995e998f97a5a0044966f094538db5f5f848f8a98f6f53f6df6f7d8f2148";

describe("registration helpers", () => {
  it("maps disclosure choices to config index", () => {
    assert.strictEqual(
      getRegistrationConfigIndex({ minimumAge: 0, ofac: false }),
      0,
    );
    assert.strictEqual(
      getRegistrationConfigIndex({ minimumAge: 18, ofac: false }),
      1,
    );
    assert.strictEqual(
      getRegistrationConfigIndex({ minimumAge: 21, ofac: false }),
      2,
    );
    assert.strictEqual(
      getRegistrationConfigIndex({ minimumAge: 0, ofac: true }),
      3,
    );
    assert.strictEqual(
      getRegistrationConfigIndex({ minimumAge: 18, ofac: true }),
      4,
    );
    assert.strictEqual(
      getRegistrationConfigIndex({ minimumAge: 21, ofac: true }),
      5,
    );
  });

  it("throws on an unsupported minimumAge instead of dropping the age gate", () => {
    for (const minimumAge of [16, 19, 65, -1, NaN]) {
      const disclosures = { minimumAge, ofac: true } as unknown as Parameters<
        typeof getRegistrationConfigIndex
      >[0];
      assert.throws(
        () => getRegistrationConfigIndex(disclosures),
        /Unsupported minimumAge/,
      );
      assert.throws(
        () => buildSimpleRegisterUserDataAscii(disclosures),
        /Unsupported minimumAge/,
      );
    }
    // Omitted minimumAge still means no age gate.
    assert.strictEqual(getRegistrationConfigIndex({ ofac: true }), 3);
  });

  it("computes chain+registry-bound challenge hash with nonce, guardian and config", () => {
    const guardian = "0x2222222222222222222222222222222222222222";
    const computed = computeRegistrationChallengeHash({
      humanIdentifier: HUMAN,
      chainId: CHAIN_ID,
      registryAddress: REGISTRY,
      nonce: 7,
      guardianAddress: guardian,
      configIndex: 4,
      action: "W",
    });

    const expected = ethers.keccak256(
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
          ethers.getAddress(HUMAN),
          BigInt(CHAIN_ID),
          ethers.getAddress(REGISTRY),
          7n,
          guardian,
          4,
          0x57, // "W"
        ],
      ),
    );

    assert.strictEqual(computed, expected);
    // Pinned vector, also asserted in contracts/test/SelfAgentRegistry.t.sol
    // (test_RegistrationChallengeHashMatchesSdkVector).
    assert.strictEqual(computed, PINNED_CHALLENGE_V2);
  });

  it("defaults the guardian to the zero address", () => {
    const base = {
      humanIdentifier: HUMAN,
      chainId: CHAIN_ID,
      registryAddress: REGISTRY,
      nonce: 0,
      configIndex: 0,
      action: "K" as const,
    };
    assert.strictEqual(
      computeRegistrationChallengeHash(base),
      computeRegistrationChallengeHash({
        ...base,
        guardianAddress: ethers.ZeroAddress,
      }),
    );
  });

  it("produces different hashes for different guardians and config indexes", () => {
    const base = {
      humanIdentifier: HUMAN,
      chainId: CHAIN_ID,
      registryAddress: REGISTRY,
      nonce: 0,
      configIndex: 0,
      action: "W" as const,
    };
    const h = computeRegistrationChallengeHash(base);
    assert.notStrictEqual(
      h,
      computeRegistrationChallengeHash({ ...base, guardianAddress: HUMAN }),
    );
    assert.notStrictEqual(
      h,
      computeRegistrationChallengeHash({ ...base, configIndex: 1 }),
    );
  });

  it("produces different hashes for the K and W actions", () => {
    const base = {
      humanIdentifier: HUMAN,
      chainId: CHAIN_ID,
      registryAddress: REGISTRY,
      nonce: 0,
      configIndex: 0,
    };
    assert.notStrictEqual(
      computeRegistrationChallengeHash({ ...base, action: "K" }),
      computeRegistrationChallengeHash({ ...base, action: "W" }),
    );
  });

  it("rejects an unknown action", () => {
    assert.throws(
      () =>
        computeRegistrationChallengeHash({
          humanIdentifier: HUMAN,
          chainId: CHAIN_ID,
          registryAddress: REGISTRY,
          nonce: 0,
          configIndex: 0,
          action: "E" as unknown as "K",
        }),
      /Invalid registration action/,
    );
  });

  it("rejects out-of-range config indexes", () => {
    for (const configIndex of [-1, 6, 1.5, NaN]) {
      assert.throws(
        () =>
          computeRegistrationChallengeHash({
            humanIdentifier: HUMAN,
            chainId: CHAIN_ID,
            registryAddress: REGISTRY,
            nonce: 0,
            configIndex,
            action: "K",
          }),
        /Invalid config index/,
      );
    }
  });

  it("produces different hashes for different nonces", () => {
    const hash0 = computeRegistrationChallengeHash({
      humanIdentifier: HUMAN,
      chainId: CHAIN_ID,
      registryAddress: REGISTRY,
      nonce: 0,
      configIndex: 0,
      action: "K",
    });
    const hash1 = computeRegistrationChallengeHash({
      humanIdentifier: HUMAN,
      chainId: CHAIN_ID,
      registryAddress: REGISTRY,
      nonce: 1,
      configIndex: 0,
      action: "K",
    });
    assert.notStrictEqual(hash0, hash1);
  });

  it("signs registration challenge and recovers expected address", async () => {
    const signed = await signRegistrationChallenge(AGENT_PK, {
      humanIdentifier: HUMAN,
      chainId: CHAIN_ID,
      registryAddress: REGISTRY,
      nonce: 0,
      configIndex: 0,
      action: "K",
    });

    const sig = ethers.Signature.from(signed.signature);
    assert.strictEqual(sig.r, signed.r);
    assert.strictEqual(sig.s, signed.s);
    assert.ok(signed.v === 27 || signed.v === 28);

    const recovered = ethers.recoverAddress(
      ethers.hashMessage(ethers.getBytes(signed.messageHash)),
      { r: signed.r, s: signed.s, v: signed.v },
    );

    assert.strictEqual(
      recovered.toLowerCase(),
      signed.agentAddress.toLowerCase(),
    );
  });

  it("builds ASCII userData with expected lengths", async () => {
    const signed = await signRegistrationChallenge(AGENT_PK, {
      humanIdentifier: HUMAN,
      chainId: CHAIN_ID,
      registryAddress: REGISTRY,
      nonce: 0,
      configIndex: 0,
      action: "K",
    });

    const agentAddr = signed.agentAddress;

    const simpleR = buildSimpleRegisterUserDataAscii({ minimumAge: 18 });
    const simpleD = buildSimpleDeregisterUserDataAscii({
      minimumAge: 21,
      ofac: true,
    });
    const advR = buildAdvancedRegisterUserDataAscii({
      agentAddress: agentAddr,
      signature: signed.signature,
      disclosures: { minimumAge: 18, ofac: true },
    });
    const advD = buildAdvancedDeregisterUserDataAscii({
      agentAddress: agentAddr,
      disclosures: { minimumAge: 21 },
    });
    const wf = buildWalletFreeRegisterUserDataAscii({
      agentAddress: agentAddr,
      guardianAddress: HUMAN,
      signature: signed.signature,
      disclosures: { minimumAge: 0, ofac: true },
    });

    assert.strictEqual(simpleR, "R1");
    assert.strictEqual(simpleD, "D5");
    assert.strictEqual(advR.length, 172);
    assert.strictEqual(advR.slice(0, 2), "K4");
    assert.strictEqual(advD.length, 42);
    assert.strictEqual(advD.slice(0, 2), "X2");
    assert.strictEqual(wf.length, 212);
    assert.strictEqual(wf.slice(0, 2), "W3");
  });

  it("builds binary userData with expected lengths and action bytes", async () => {
    const signed = await signRegistrationChallenge(AGENT_PK, {
      humanIdentifier: HUMAN,
      chainId: CHAIN_ID,
      registryAddress: REGISTRY,
      nonce: 0,
      configIndex: 0,
      action: "K",
    });

    const simpleR = buildSimpleRegisterUserDataBinary({ minimumAge: 18 });
    const simpleD = buildSimpleDeregisterUserDataBinary({
      minimumAge: 21,
      ofac: true,
    });
    const advR = buildAdvancedRegisterUserDataBinary({
      agentAddress: signed.agentAddress,
      signature: signed.signature,
      disclosures: { minimumAge: 18, ofac: true },
    });
    const advD = buildAdvancedDeregisterUserDataBinary({
      agentAddress: signed.agentAddress,
      disclosures: { minimumAge: 21 },
    });
    const wf = buildWalletFreeRegisterUserDataBinary({
      agentAddress: signed.agentAddress,
      guardianAddress: HUMAN,
      signature: signed.signature,
      disclosures: { ofac: true },
    });

    const simpleRBytes = ethers.getBytes(simpleR);
    const simpleDBytes = ethers.getBytes(simpleD);
    const advRBytes = ethers.getBytes(advR);
    const advDBytes = ethers.getBytes(advD);
    const wfBytes = ethers.getBytes(wf);

    assert.strictEqual(simpleRBytes.length, 2);
    assert.strictEqual(simpleRBytes[0], 0x01);
    assert.strictEqual(simpleRBytes[1], 0x01);

    assert.strictEqual(simpleDBytes.length, 2);
    assert.strictEqual(simpleDBytes[0], 0x02);
    assert.strictEqual(simpleDBytes[1], 0x05);

    assert.strictEqual(advRBytes.length, 87);
    assert.strictEqual(advRBytes[0], 0x03);
    assert.strictEqual(advRBytes[1], 0x04);

    assert.strictEqual(advDBytes.length, 22);
    assert.strictEqual(advDBytes[0], 0x04);
    assert.strictEqual(advDBytes[1], 0x02);

    assert.strictEqual(wfBytes.length, 107);
    assert.strictEqual(wfBytes[0], 0x05);
    assert.strictEqual(wfBytes[1], 0x03);
  });
});
