// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/**
 * POST /api/agent/register/ed25519-challenge — get the Ed25519 registration
 * challenge (step 1 of the Ed25519 flow).
 *
 * Auth: none. Rate limit: 10/min per IP.
 * Returns the challenge hash (built from the key's on-chain nonce) that the
 * agent signs and sends as ed25519Signature to POST /api/agent/register.
 * The challenge covers the guardian and the verification config index, so
 * mode, humanAddress and disclosures must match the later register call.
 */

import type { NextRequest } from "next/server";
import { ethers } from "ethers";
import { getRegistrationConfigIndex } from "@selfxyz/agent-sdk";
import {
  computeEd25519ChallengeHash,
  deriveEd25519Address,
  isValidEd25519PubkeyHex,
} from "@/lib/ed25519";
import {
  ERRORS,
  getNetworkConfig,
  isValidNetwork,
  parseAddress,
  jsonResponse,
  errorResponse,
  corsResponse,
  getClientIp,
  rateLimitResponse,
  readJsonObjectBody,
  parseDisclosures,
} from "@/lib/agent-api-helpers";
import { typedRegistry } from "@/lib/contract-types";
import { checkRateLimit } from "@/lib/rate-limit";
import { normalizeMode } from "@/lib/registration-modes";

/**
 * Fetch the key's registry nonce and compute the challenge hash to sign.
 *
 * @param req - JSON body: {pubkey (64 hex, no 0x), network, humanAddress?
 *   (guardian for ed25519-linked; defaults to the pubkey's derived address),
 *   mode? ("ed25519" | "ed25519-linked"; defaults to "ed25519-linked" when
 *   humanAddress is given, else "ed25519"), disclosures? (same object as
 *   POST /api/agent/register; selects the config index)}.
 * @returns 200 {challengeHash, nonce (decimal string), configIndex}; 400 {error} validation;
 *   413 {error} body too large; 429 {error, retryAfterMs}; 502 {error} nonce
 *   lookup failed.
 */
export async function POST(req: NextRequest) {
  const rl = await checkRateLimit({
    key: `ed25519-challenge:${getClientIp(req)}`,
    limit: 10,
    windowMs: 60_000,
  });
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterMs);
  }

  const parsed = await readJsonObjectBody(req);
  if (!parsed.ok) return parsed.response;
  const {
    pubkey,
    network,
    humanAddress: rawHumanAddress,
    mode: rawMode,
    disclosures: rawDisclosures,
  } = parsed.body;

  if (!isValidEd25519PubkeyHex(pubkey)) {
    return errorResponse(
      "Invalid Ed25519 public key (must be 64-char hex, no 0x prefix)",
      400,
    );
  }
  if (typeof network !== "string" || !isValidNetwork(network)) {
    return errorResponse(ERRORS.invalidNetwork, 400);
  }

  const humanAddress =
    rawHumanAddress === undefined
      ? deriveEd25519Address(pubkey)
      : parseAddress(rawHumanAddress);
  if (!humanAddress) {
    return errorResponse(
      "humanAddress must be a non-zero 0x-prefixed Ethereum address",
      400,
    );
  }

  // Mirrors POST /api/agent/register: only ed25519-linked sets a guardian.
  const mode =
    rawMode === undefined
      ? rawHumanAddress === undefined
        ? "ed25519"
        : "ed25519-linked"
      : normalizeMode(rawMode);
  if (mode !== "ed25519" && mode !== "ed25519-linked") {
    return errorResponse('mode must be "ed25519" or "ed25519-linked"', 400);
  }
  if (mode === "ed25519-linked" && rawHumanAddress === undefined) {
    return errorResponse("humanAddress is required for ed25519-linked", 400);
  }
  const guardian = mode === "ed25519-linked" ? humanAddress : undefined;

  const parsedDisclosures = parseDisclosures(rawDisclosures);
  if (!parsedDisclosures.ok) {
    return errorResponse(parsedDisclosures.error, 400);
  }
  const configIndex = getRegistrationConfigIndex({
    minimumAge: parsedDisclosures.disclosures.minimumAge,
    ofac: parsedDisclosures.disclosures.ofac,
  });

  const networkConfig = getNetworkConfig(network);
  let nonce: bigint;
  try {
    const provider = new ethers.JsonRpcProvider(networkConfig.rpcUrl);
    const registry = typedRegistry(networkConfig.registryAddress, provider);
    nonce = await registry.ed25519Nonce("0x" + pubkey.toLowerCase());
  } catch (err) {
    console.error("ed25519-challenge: nonce lookup failed", err);
    return errorResponse(ERRORS.rpc, 502);
  }

  const challengeHash = computeEd25519ChallengeHash({
    humanAddress,
    chainId: BigInt(networkConfig.chainId),
    registryAddress: networkConfig.registryAddress,
    nonce,
    guardian,
    configIndex,
  });

  return jsonResponse({
    challengeHash,
    nonce: nonce.toString(),
    configIndex,
  });
}

/**
 * Answer the CORS preflight.
 *
 * @returns 204 with CORS headers.
 */
export function OPTIONS() {
  return corsResponse();
}
