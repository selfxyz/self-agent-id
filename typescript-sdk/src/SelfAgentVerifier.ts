// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/**
 * Service-side verification of signed agent requests (`SelfAgentVerifier`),
 * its builder, the Express `auth()` middleware and the standalone `verifyAgent()`.
 *
 * Caches (on-chain status, replay, rate limits) are in-memory and per process.
 */

import * as ed from "@noble/ed25519";
import { createHash } from "node:crypto";
import { ethers } from "ethers";

// @noble/ed25519 v3 requires a SHA-512 implementation for sync methods.
if (!ed.hashes.sha512) {
  ed.hashes.sha512 = (message: Uint8Array) =>
    new Uint8Array(createHash("sha512").update(message).digest());
}
import {
  HEADERS,
  DEFAULT_MAX_AGE_MS,
  DEFAULT_MAX_CLOCK_SKEW_MS,
  DEFAULT_REPLAY_CACHE_MAX_ENTRIES,
  DEFAULT_REPLAY_CACHE_MAX_ENTRIES_PER_SIGNER,
  DEFAULT_CACHE_TTL_MS,
  NETWORKS,
  DEFAULT_NETWORK,
  REAUTH_BASE_URL,
  CHAIN_IDS,
} from "./constants";
import type { NetworkName } from "./constants";
import { isOfacClear } from "./ofac";
import { canonicalizeSigningUrl, computeSigningMessage } from "./signing";
import type { VerifyResult } from "./types";
import { isProofExpiringSoon } from "./types";

import { typedRegistry, type TypedRegistryContract } from "./contract-types";

/** Constructor options for `SelfAgentVerifier`. Every field is optional. */
export interface VerifierConfig {
  /** Network to use: "mainnet" (default) or "testnet" */
  network?: NetworkName;
  /** Override: custom registry address (takes precedence over network) */
  registryAddress?: string;
  /** Override: custom RPC URL (takes precedence over network) */
  rpcUrl?: string;
  /** Max age for signed timestamps (default: 5 min) */
  maxAgeMs?: number;
  /**
   * How far a signed timestamp may be ahead of the verifier's clock
   * (default: 30 s). Timestamps further in the future are rejected.
   */
  maxClockSkewMs?: number;
  /**
   * TTL in milliseconds for the on-chain status cache (default: 10 s).
   *
   * A cached status (registration, proof freshness, sybil count, proof
   * provider) is reused until it expires, so an agent that is deregistered or
   * whose proof is revoked can still be accepted for up to this long. Shorter
   * values pick up registry changes sooner but make more RPC calls; `0`
   * disables caching so every `verify()` reads the registry. Must be a finite,
   * non-negative number; anything else throws a `RangeError`.
   */
  cacheTtlMs?: number;
  /** Max agents allowed per human (default: 1 = sybil resistant). Set to 0 to disable. */
  maxAgentsPerHuman?: number;
  /** Include ZK-attested credentials in verification result (default: false) */
  includeCredentials?: boolean;
  /**
   * Require that the agent's proof-of-human was provided by Self Protocol.
   *
   * When true (default), the verifier checks that `getProofProvider(agentId)`
   * matches the registry's `selfProofProvider()` address. This prevents agents
   * verified by third-party providers from being accepted.
   *
   * Set to false only if you intentionally want to accept agents verified by
   * any approved provider on the registry.
   */
  requireSelfProvider?: boolean;
  /**
   * Accept each signed request at most once within its validity window
   * (default: true). Uses an in-memory replay cache per verifier instance,
   * keyed on the signer (recovered address, or Ed25519 public key) and the
   * signed message hash, so every encoding of one signature counts once.
   */
  enableReplayProtection?: boolean;
  /**
   * Replay cache capacity (default: 10k). Only accepted requests stay in the
   * cache, each for at most `maxAgeMs + maxClockSkewMs` after it was received.
   * When the cache is full of unexpired entries, new requests are rejected
   * with "Replay cache full" rather than evicting live entries, so size it
   * above the peak number of accepted requests per `maxAgeMs + maxClockSkewMs`
   * window (the default covers about 30 requests/s with the 5-minute window).
   */
  replayCacheMaxEntries?: number;
  /**
   * Max live replay-cache entries per signer (recovered secp256k1 address, or
   * Ed25519 public key). Default: 1,000 (10% of the default total), capped at
   * `replayCacheMaxEntries` when that is set lower.
   *
   * Keeps one agent from filling the shared cache: a signer at its limit gets
   * "Replay cache signer limit reached" until its own entries expire, while
   * other signers are still accepted. Nothing is evicted. Set it at or above
   * the peak number of requests one agent has accepted per
   * `maxAgeMs + maxClockSkewMs` window (the default allows about 3
   * requests/s per agent with the 5-minute window). Must be a positive
   * integer no larger than `replayCacheMaxEntries`, otherwise the constructor
   * throws a `RangeError`.
   */
  replayCacheMaxEntriesPerSigner?: number;
  /**
   * Minimum age for agent's human (credential check, default: disabled).
   * A value above 0 enables credential fetching; verification fails closed
   * when the credentials cannot be read.
   */
  minimumAge?: number;
  /**
   * Require OFAC screening passed (credential check, default: false).
   * Enables credential fetching; verification fails closed when the
   * credentials cannot be read.
   */
  requireOFACPassed?: boolean;
  /**
   * Require nationality in list (credential check, default: disabled).
   * A non-empty list enables credential fetching; verification fails closed
   * when the credentials cannot be read.
   */
  allowedNationalities?: string[];
  /** In-memory per-agent rate limiting */
  rateLimitConfig?: RateLimitConfig;
}

/** Rate limit configuration for per-agent request throttling */
export interface RateLimitConfig {
  /** Max requests per agent per minute */
  perMinute?: number;
  /** Max requests per agent per hour */
  perHour?: number;
}

/**
 * Flat config for `SelfAgentVerifier.fromConfig()`. Field names mirror the
 * builder methods; any credential requirement turns on credential fetching.
 */
export interface VerifierFromConfig {
  network?: NetworkName;
  registryAddress?: string;
  rpcUrl?: string;
  /** Minimum age (maps to `minimumAge`) */
  requireAge?: number;
  /** Require OFAC screening passed */
  requireOFAC?: boolean;
  /** Allowed nationality codes */
  requireNationality?: string[];
  requireSelfProvider?: boolean;
  /** Max agents per human (default 1; 0 disables) */
  sybilLimit?: number;
  rateLimit?: RateLimitConfig;
  /** Replay protection (default true) */
  replayProtection?: boolean;
  /** Replay cache capacity (see `VerifierConfig.replayCacheMaxEntries`) */
  replayCacheMaxEntries?: number;
  /** Per-signer replay cache limit (see `VerifierConfig.replayCacheMaxEntriesPerSigner`) */
  replayCacheMaxEntriesPerSigner?: number;
  maxAgeMs?: number;
  /** Allowed future clock skew (see `VerifierConfig.maxClockSkewMs`) */
  maxClockSkewMs?: number;
  /** On-chain status cache TTL in ms (default 10 s; 0 disables). See `VerifierConfig.cacheTtlMs`. */
  cacheTtlMs?: number;
}

/** ZK-attested credential claims stored on-chain for an agent (empty strings when not disclosed). */
export interface AgentCredentials {
  issuingState: string;
  name: string[];
  idNumber: string;
  nationality: string;
  dateOfBirth: string;
  gender: string;
  expiryDate: string;
  olderThan: bigint;
  ofac: boolean[];
}

/** Outcome of `SelfAgentVerifier.verify()`. Identity fields are zero when the signature check failed. */
export interface VerificationResult {
  /** True only if every check passed */
  valid: boolean;
  /** The agent's Ethereum address (recovered from signature) */
  agentAddress: string;
  /** The agent's on-chain key (bytes32) */
  agentKey: string;
  /** On-chain agent ID; 0n if not registered */
  agentId: bigint;
  /** Number of agents registered by the same human (0n when the sybil check is disabled) */
  agentCount: bigint;
  /** Human's nullifier, for rate limiting by human (0n when the sybil check is disabled) */
  nullifier: bigint;
  /** ZK-attested credentials (only populated when includeCredentials is true) */
  credentials?: AgentCredentials;
  /**
   * Whether the human passed an OFAC screening that the hub enforced, the rule
   * `requireOFAC()` applies. Set with `credentials`; undefined if it could not
   * be read. Use this rather than the raw `credentials.ofac` flags.
   */
  ofacClear?: boolean;
  /** Why verification failed (unset when valid) */
  error?: string;
  /** Milliseconds until the rate limit resets (only set when rate limited) */
  retryAfterMs?: number;
  /** When the agent's human proof expires (undefined if no expiry set) */
  proofExpiresAt?: Date;
  /** Number of days until the proof expires (undefined if no expiry set, negative if already expired) */
  daysUntilExpiry?: number;
  /** Whether the proof has not expired yet but expires within 30 days */
  isExpiringSoon?: boolean;
}

/** The verified agent that {@link SelfAgentVerifier.auth} attaches as `req.agent`. */
export interface VerifiedAgent {
  /** Agent address (recovered from the signature, or derived from the Ed25519 key) */
  address: string;
  agentKey: string;
  agentId: bigint;
  agentCount: bigint;
  nullifier: bigint;
  credentials?: AgentCredentials;
  /** Passed an enforced OFAC screening (see `VerificationResult.ofacClear`). */
  ofacClear?: boolean;
}

declare global {
  // Types `req.agent` for Express users (merges with @types/express).
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by `SelfAgentVerifier.auth()` once the request is verified. */
      agent?: VerifiedAgent;
    }
  }
}

/** Cached on-chain status for one agent key. */
interface CacheEntry {
  isVerified: boolean;
  isProofFresh: boolean;
  agentId: bigint;
  agentCount: bigint;
  nullifier: bigint;
  providerAddress: string;
  proofExpiresAtTimestamp: bigint;
  /** Cache entry expiry (ms since epoch) */
  expiresAt: number;
}

/**
 * Replay-cache entry. `expiresAt` is the signed timestamp + maxAgeMs, the last
 * millisecond at which `verify()` still accepts that timestamp.
 */
interface ReplayEntry {
  expiresAt: number;
  /** Signer the entry is counted against (see `replaySignerCounts`). */
  signer: string;
}

/**
 * Validate an on-chain status cache TTL.
 *
 * @param ms - TTL in milliseconds.
 * @returns The same value when it is a finite, non-negative number.
 * @throws RangeError if `ms` is negative, NaN or not finite.
 */
function assertValidCacheTtl(ms: number): number {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    throw new RangeError(
      `cacheTtlMs must be a finite, non-negative number of milliseconds (0 disables caching); received ${String(ms)}`,
    );
  }
  return ms;
}

// ── Rate limiter: sliding window, keyed by agent address ────────────────────

/** Request timestamps (ms) for one agent within the last hour. */
interface RateBucket {
  timestamps: number[];
}

/** In-memory sliding-window rate limiter (per minute and/or per hour). */
class RateLimiter {
  private perMinute: number;
  private perHour: number;
  private buckets = new Map<string, RateBucket>();

  /**
   * @param config - Limits; an unset or 0 limit is not enforced.
   */
  constructor(config: RateLimitConfig) {
    this.perMinute = config.perMinute ?? 0;
    this.perHour = config.perHour ?? 0;
  }

  /**
   * Check the limits for an agent and record the request if allowed.
   *
   * @param agentAddress - Agent address (case-insensitive key).
   * @returns null if allowed, or `{ error, retryAfterMs }` if rate limited.
   */
  check(agentAddress: string): { error: string; retryAfterMs: number } | null {
    const now = Date.now();
    const key = agentAddress.toLowerCase();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [] };
      this.buckets.set(key, bucket);
    }

    // Prune timestamps older than 1 hour (the longest window).
    const oneHourAgo = now - 60 * 60 * 1000;
    bucket.timestamps = bucket.timestamps.filter((t) => t > oneHourAgo);

    if (this.perMinute > 0) {
      const oneMinuteAgo = now - 60 * 1000;
      const recentMinute = bucket.timestamps.filter((t) => t > oneMinuteAgo);
      if (recentMinute.length >= this.perMinute) {
        const oldest = recentMinute[0];
        const retryAfterMs = oldest + 60 * 1000 - now;
        return {
          error: `Rate limit exceeded (${this.perMinute}/min)`,
          retryAfterMs: Math.max(1, retryAfterMs),
        };
      }
    }

    if (this.perHour > 0) {
      if (bucket.timestamps.length >= this.perHour) {
        const oldest = bucket.timestamps[0];
        const retryAfterMs = oldest + 60 * 60 * 1000 - now;
        return {
          error: `Rate limit exceeded (${this.perHour}/hr)`,
          retryAfterMs: Math.max(1, retryAfterMs),
        };
      }
    }

    bucket.timestamps.push(now);
    return null;
  }
}

// ── VerifierBuilder: chainable builder API ──────────────────────────────────

/**
 * Chainable builder for `SelfAgentVerifier` (get one from `SelfAgentVerifier.create()`).
 * Every setter returns the builder; unset options keep the verifier defaults.
 */
export class VerifierBuilder {
  private _network?: NetworkName;
  private _registryAddress?: string;
  private _rpcUrl?: string;
  private _maxAgeMs?: number;
  private _maxClockSkewMs?: number;
  private _cacheTtlMs?: number;
  private _maxAgentsPerHuman?: number;
  private _includeCredentials?: boolean;
  private _requireSelfProvider?: boolean;
  private _enableReplayProtection?: boolean;
  private _replayCacheMaxEntriesPerSigner?: number;
  private _minimumAge?: number;
  private _requireOFACPassed?: boolean;
  private _allowedNationalities?: string[];
  private _rateLimitConfig?: RateLimitConfig;

  /**
   * Set the network.
   *
   * @param name - "mainnet" or "testnet".
   * @returns This builder.
   */
  network(name: NetworkName): this {
    this._network = name;
    return this;
  }

  /**
   * Set a custom registry address (overrides the network's).
   *
   * @param addr - Registry contract address.
   * @returns This builder.
   */
  registry(addr: string): this {
    this._registryAddress = addr;
    return this;
  }

  /**
   * Set a custom RPC URL (overrides the network's).
   *
   * @param url - JSON-RPC endpoint.
   * @returns This builder.
   */
  rpc(url: string): this {
    this._rpcUrl = url;
    return this;
  }

  /**
   * Require the agent's human to be at least `n` years old (enables credential fetching).
   *
   * @param n - Minimum age, compared with the on-chain `olderThan`.
   * @returns This builder.
   */
  requireAge(n: number): this {
    this._minimumAge = n;
    return this;
  }

  /**
   * Require OFAC screening passed (enables credential fetching).
   *
   * @returns This builder.
   */
  requireOFAC(): this {
    this._requireOFACPassed = true;
    return this;
  }

  /**
   * Require the human's nationality to be one of `codes` (enables credential fetching).
   *
   * @param codes - Allowed nationality codes, as stored on-chain.
   * @returns This builder.
   */
  requireNationality(...codes: string[]): this {
    this._allowedNationalities = codes;
    return this;
  }

  /**
   * Require (or stop requiring) Self Protocol as proof provider. Required by default.
   *
   * @param enabled - Pass `false` to accept any proof provider (default true).
   * @returns This builder.
   */
  requireSelfProvider(enabled = true): this {
    this._requireSelfProvider = enabled;
    return this;
  }

  /**
   * Set the max agents per human.
   *
   * @param n - Limit (default 1; 0 disables the check).
   * @returns This builder.
   */
  sybilLimit(n: number): this {
    this._maxAgentsPerHuman = n;
    return this;
  }

  /**
   * Enable in-memory per-agent rate limiting.
   *
   * @param config - Per-minute and/or per-hour limits.
   * @returns This builder.
   */
  rateLimit(config: RateLimitConfig): this {
    this._rateLimitConfig = config;
    return this;
  }

  /**
   * Enable or disable replay protection (default: on).
   *
   * @param enabled - False to accept repeated signatures.
   * @returns This builder.
   */
  replayProtection(enabled = true): this {
    this._enableReplayProtection = enabled;
    return this;
  }

  /**
   * Set the max live replay-cache entries per signer
   * (see `VerifierConfig.replayCacheMaxEntriesPerSigner`).
   *
   * @param n - Positive integer, at most the replay cache capacity (default 1,000).
   * @returns This builder.
   */
  replayCachePerSignerLimit(n: number): this {
    this._replayCacheMaxEntriesPerSigner = n;
    return this;
  }

  /**
   * Include ZK credentials in the verification result.
   *
   * @returns This builder.
   */
  includeCredentials(): this {
    this._includeCredentials = true;
    return this;
  }

  /**
   * Set the max signed-timestamp age.
   *
   * @param ms - Window in milliseconds (default 5 minutes).
   * @returns This builder.
   */
  maxAge(ms: number): this {
    this._maxAgeMs = ms;
    return this;
  }

  /**
   * Set how far a signed timestamp may be ahead of the verifier's clock.
   *
   * @param ms - Allowance in milliseconds (default 30 seconds).
   * @returns This builder.
   */
  maxClockSkew(ms: number): this {
    this._maxClockSkewMs = ms;
    return this;
  }

  /**
   * Set the on-chain status cache TTL.
   *
   * Cached status is reused until it expires, so a deregistered or revoked
   * agent can still be accepted for up to `ms`. Shorter values pick up
   * registry changes sooner but make more RPC calls; `0` disables caching so
   * every `verify()` reads the registry.
   *
   * @param ms - TTL in milliseconds (default 10 seconds; `0` disables).
   * @returns This builder.
   * @throws RangeError if `ms` is negative, NaN or not finite.
   */
  cacheTtl(ms: number): this {
    this._cacheTtlMs = assertValidCacheTtl(ms);
    return this;
  }

  /**
   * Build the verifier. Credential fetching is enabled automatically when any
   * credential requirement is set.
   *
   * @returns A configured `SelfAgentVerifier`.
   */
  build(): SelfAgentVerifier {
    const needsCredentials =
      this._minimumAge != null ||
      this._requireOFACPassed ||
      (this._allowedNationalities && this._allowedNationalities.length > 0);

    return new SelfAgentVerifier({
      network: this._network,
      registryAddress: this._registryAddress,
      rpcUrl: this._rpcUrl,
      maxAgeMs: this._maxAgeMs,
      maxClockSkewMs: this._maxClockSkewMs,
      cacheTtlMs: this._cacheTtlMs,
      maxAgentsPerHuman: this._maxAgentsPerHuman,
      includeCredentials:
        needsCredentials || this._includeCredentials || undefined,
      requireSelfProvider: this._requireSelfProvider,
      enableReplayProtection: this._enableReplayProtection,
      replayCacheMaxEntriesPerSigner: this._replayCacheMaxEntriesPerSigner,
      minimumAge: this._minimumAge,
      requireOFACPassed: this._requireOFACPassed,
      allowedNationalities: this._allowedNationalities,
      rateLimitConfig: this._rateLimitConfig,
    });
  }
}

// ── SelfAgentVerifier ───────────────────────────────────────────────────────

/**
 * Service-side verifier for Self Agent ID requests.
 *
 * Checks, in order: timestamp freshness, signature (ECDSA recovery or Ed25519),
 * replay, on-chain registration, proof freshness, Self proof provider, sybil
 * limit, credential requirements, rate limit. Each signed request is accepted
 * at most once per verifier instance while its timestamp is valid.
 *
 * The signer address is RECOVERED from the signature, never trusted from headers,
 * so you can't claim to be an agent without holding its private key.
 * Configure with `new SelfAgentVerifier(config)`, `create()` (builder) or `fromConfig()`.
 *
 * @example
 * ```ts
 * const verifier = SelfAgentVerifier.create().network("testnet").requireAge(18).build();
 * // auth() needs the exact body bytes: keep them while parsing JSON.
 * app.use(express.json({ verify: (req, _res, buf) => { (req as { rawBody?: Buffer }).rawBody = buf; } }));
 * app.use("/api", verifier.auth()); // sets req.agent on success
 * ```
 */
export class SelfAgentVerifier {
  private registry: TypedRegistryContract;
  private maxAgeMs: number;
  private maxClockSkewMs: number;
  private cacheTtlMs: number;
  private maxAgentsPerHuman: number;
  private includeCredentials: boolean;
  private requireSelfProvider: boolean;
  private enableReplayProtection: boolean;
  private replayCacheMaxEntries: number;
  private replayCacheMaxEntriesPerSigner: number;
  private minimumAge: number | undefined;
  private requireOFACPassed: boolean;
  private allowedNationalities: string[] | undefined;
  /** True when any check above needs the agent's credentials. */
  private hasCredentialPolicy: boolean;
  private rateLimiter: RateLimiter | null;
  private cache = new Map<string, CacheEntry>();
  private replayCache = new Map<string, ReplayEntry>();
  /** Live replay entries per signer; zero counts are deleted. */
  private replaySignerCounts = new Map<string, number>();
  /**
   * Replay keys of verified signatures whose agent checks are in flight.
   * Rejects concurrent duplicates; not counted against the cache limits.
   */
  private pendingReplayKeys = new Set<string>();
  private selfProviderCache: { address: string; expiresAt: number } | null =
    null;

  /**
   * Create a verifier. With no config it verifies against mainnet with
   * sybil limit 1, replay protection and the Self provider check on.
   *
   * @param config - Optional overrides (see `VerifierConfig`).
   * @throws RangeError if `replayCacheMaxEntriesPerSigner` is not a positive
   *   integer or exceeds `replayCacheMaxEntries`.
   */
  constructor(config: VerifierConfig = {}) {
    const net = NETWORKS[config.network ?? DEFAULT_NETWORK];
    const provider = new ethers.JsonRpcProvider(config.rpcUrl ?? net.rpcUrl);
    this.registry = typedRegistry(
      config.registryAddress ?? net.registryAddress,
      provider,
    );
    this.maxAgeMs = config.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.maxClockSkewMs = config.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS;
    this.cacheTtlMs = assertValidCacheTtl(
      config.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS,
    );
    this.maxAgentsPerHuman = config.maxAgentsPerHuman ?? 1;
    this.requireSelfProvider = config.requireSelfProvider ?? true;
    this.enableReplayProtection = config.enableReplayProtection ?? true;
    this.replayCacheMaxEntries =
      config.replayCacheMaxEntries ?? DEFAULT_REPLAY_CACHE_MAX_ENTRIES;
    const perSigner = config.replayCacheMaxEntriesPerSigner;
    if (perSigner === undefined) {
      this.replayCacheMaxEntriesPerSigner = Math.min(
        DEFAULT_REPLAY_CACHE_MAX_ENTRIES_PER_SIGNER,
        this.replayCacheMaxEntries,
      );
    } else if (
      !Number.isInteger(perSigner) ||
      perSigner < 1 ||
      perSigner > this.replayCacheMaxEntries
    ) {
      throw new RangeError(
        "replayCacheMaxEntriesPerSigner must be a positive integer no larger " +
          `than replayCacheMaxEntries (${this.replayCacheMaxEntries}); got ${perSigner}`,
      );
    } else {
      this.replayCacheMaxEntriesPerSigner = perSigner;
    }
    this.minimumAge = config.minimumAge;
    this.requireOFACPassed = config.requireOFACPassed ?? false;
    this.allowedNationalities = config.allowedNationalities;
    this.hasCredentialPolicy =
      (this.minimumAge != null && this.minimumAge > 0) ||
      this.requireOFACPassed ||
      (this.allowedNationalities != null &&
        this.allowedNationalities.length > 0);
    // A credential policy always needs the credentials, even if
    // includeCredentials was not set explicitly.
    this.includeCredentials =
      (config.includeCredentials ?? false) || this.hasCredentialPolicy;
    this.rateLimiter = config.rateLimitConfig
      ? new RateLimiter(config.rateLimitConfig)
      : null;
  }

  /**
   * Start a chainable builder.
   *
   * @returns A new `VerifierBuilder`.
   */
  static create(): VerifierBuilder {
    return new VerifierBuilder();
  }

  /**
   * Create a verifier from a flat config object. Credential fetching is
   * enabled automatically when any credential requirement is set.
   *
   * @param cfg - Flat options (see `VerifierFromConfig`).
   * @returns A configured verifier.
   */
  static fromConfig(cfg: VerifierFromConfig): SelfAgentVerifier {
    const needsCredentials =
      cfg.requireAge != null ||
      cfg.requireOFAC ||
      (cfg.requireNationality && cfg.requireNationality.length > 0);

    return new SelfAgentVerifier({
      network: cfg.network,
      registryAddress: cfg.registryAddress,
      rpcUrl: cfg.rpcUrl,
      maxAgeMs: cfg.maxAgeMs,
      maxClockSkewMs: cfg.maxClockSkewMs,
      cacheTtlMs: cfg.cacheTtlMs,
      maxAgentsPerHuman: cfg.sybilLimit,
      includeCredentials: needsCredentials || undefined,
      requireSelfProvider: cfg.requireSelfProvider,
      enableReplayProtection: cfg.replayProtection,
      replayCacheMaxEntries: cfg.replayCacheMaxEntries,
      replayCacheMaxEntriesPerSigner: cfg.replayCacheMaxEntriesPerSigner,
      minimumAge: cfg.requireAge,
      requireOFACPassed: cfg.requireOFAC,
      allowedNationalities: cfg.requireNationality,
      rateLimitConfig: cfg.rateLimit,
    });
  }

  /**
   * Verify a signed agent request.
   *
   * The agent's identity is derived from the signature itself — not from
   * any header that could be spoofed. This is the key security property.
   *
   * @param params - Values taken from the request and its `x-self-agent-*` headers.
   * @param params.signature - `x-self-agent-signature`.
   * @param params.timestamp - `x-self-agent-timestamp` (Unix ms).
   * @param params.method - HTTP method.
   * @param params.url - Request URL or path (only path + query are compared).
   * @param params.body - The exact raw body received; never a re-serialised parsed body.
   * @param params.keytype - `x-self-agent-keytype`; "ed25519" selects Ed25519 verification.
   * @param params.agentKey - `x-self-agent-key`; required for Ed25519.
   * @returns A result with `valid` and, on failure, `error` (plus `retryAfterMs` when rate limited).
   * @throws If an on-chain status RPC call fails.
   */
  async verify(params: {
    signature: string;
    timestamp: string;
    method: string;
    url: string;
    body?: string;
    /** Key type indicator — when "ed25519", uses Ed25519 verification */
    keytype?: string;
    /** Agent's public key (required for Ed25519, informational for secp256k1) */
    agentKey?: string;
  }): Promise<VerificationResult> {
    const { signature, timestamp, method, url, body, keytype } = params;
    const empty: VerificationResult = {
      valid: false,
      agentAddress: ethers.ZeroAddress,
      agentKey: ethers.ZeroHash,
      agentId: 0n,
      agentCount: 0n,
      nullifier: 0n,
    };

    // 1. Timestamp freshness: at most maxAgeMs old, at most maxClockSkewMs ahead.
    const ts = parseInt(timestamp, 10);
    const nowMs = Date.now();
    if (
      isNaN(ts) ||
      nowMs - ts > this.maxAgeMs ||
      ts - nowMs > this.maxClockSkewMs
    ) {
      return { ...empty, error: "Timestamp expired or invalid" };
    }

    // 2. Reconstruct the signed message
    const canonicalUrl = canonicalizeSigningUrl(url);
    const message = computeSigningMessage(
      timestamp,
      method,
      canonicalUrl,
      body,
    );

    let signerAddress: string;
    let agentKey: string;
    // Replay signer: the recovered address or the verified Ed25519 key.
    let signerKey: string;

    if (keytype === "ed25519") {
      // 3a. Ed25519: verify against the supplied public key.
      if (!params.agentKey) {
        return {
          ...empty,
          error: "Missing agent key for Ed25519 verification",
        };
      }

      try {
        const msgBytes = ethers.getBytes(message); // 32-byte keccak256 hash
        const sigBytes = ethers.getBytes(signature); // 64-byte Ed25519 signature
        const pubkeyBytes = ethers.getBytes(params.agentKey); // 32-byte Ed25519 pubkey
        const valid = await ed.verifyAsync(sigBytes, msgBytes, pubkeyBytes);
        if (!valid) {
          return { ...empty, error: "Invalid Ed25519 signature" };
        }
      } catch {
        return { ...empty, error: "Invalid Ed25519 signature" };
      }

      agentKey = params.agentKey;
      // Matches Ed25519Verifier.deriveAddress on-chain.
      const pubkeyBytes = ethers.getBytes(params.agentKey);
      const hash = ethers.keccak256(pubkeyBytes);
      signerAddress = ethers.getAddress("0x" + hash.slice(-40));
      signerKey = `ed25519:${ethers.hexlify(pubkeyBytes)}`;
    } else {
      // 3b. secp256k1: recover the signer address from the signature.
      try {
        signerAddress = ethers.verifyMessage(
          ethers.getBytes(message),
          signature,
        );
      } catch {
        return { ...empty, error: "Invalid signature" };
      }

      agentKey = ethers.zeroPadValue(signerAddress, 32);
      signerKey = `secp256k1:${signerAddress.toLowerCase()}`;
    }

    // 4. Replay: accept each signer + signed message once.
    //    - Keyed on the signer and the message hash, not the signature bytes,
    //      so every encoding of one signature maps to the same entry.
    //    - Checked only after the signature verified, so a request can only
    //      match the entry of a message its own key signed.
    //    - Marked pending synchronously before the on-chain calls, so
    //      concurrent duplicates are rejected while the first one is in
    //      flight. Pending keys do not use cache capacity.
    //    - Recorded (and counted against the signer, which may hold at most
    //      replayCacheMaxEntriesPerSigner live entries) only after the agent
    //      checks pass; failed or thrown checks leave no entry.
    if (!this.enableReplayProtection) {
      return this.checkAgent(signerAddress, agentKey);
    }

    const replayKey = `${signerKey}:${message.toLowerCase()}`;
    const rejected = (error: string): VerificationResult => ({
      ...empty,
      agentAddress: signerAddress,
      agentKey,
      error,
    });
    if (this.isReplay(replayKey)) return rejected("Replay detected");

    this.pendingReplayKeys.add(replayKey);
    let result: VerificationResult;
    try {
      result = await this.checkAgent(signerAddress, agentKey);
    } finally {
      this.pendingReplayKeys.delete(replayKey);
    }
    if (!result.valid) return result;

    const replayError = this.recordReplay(signerKey, replayKey, ts);
    return replayError ? rejected(replayError) : result;
  }

  /**
   * Run the on-chain, provider, sybil, credential and rate-limit checks
   * (steps 5-11 of `verify()`) for an authenticated signer.
   *
   * @param signerAddress - Address recovered (or derived) from the signature.
   * @param agentKey - bytes32 agent key for the registry lookups.
   * @returns The verification result.
   * @throws If an on-chain status RPC call fails.
   */
  private async checkAgent(
    signerAddress: string,
    agentKey: string,
  ): Promise<VerificationResult> {
    // 5. On-chain status (cached)
    const {
      isVerified,
      isProofFresh,
      agentId,
      agentCount,
      nullifier,
      providerAddress,
      proofExpiresAtTimestamp,
    } = await this.checkOnChain(agentKey);

    const proofExpiresAt =
      proofExpiresAtTimestamp > 0n
        ? new Date(Number(proofExpiresAtTimestamp) * 1000)
        : undefined;
    const now = Math.floor(Date.now() / 1000);
    const daysUntilExpiry =
      proofExpiresAtTimestamp > 0n
        ? Math.floor((Number(proofExpiresAtTimestamp) - now) / 86400)
        : undefined;
    const isExpiringSoon =
      proofExpiresAt !== undefined && isProofExpiringSoon(proofExpiresAt);

    if (!isVerified) {
      return {
        valid: false,
        agentAddress: signerAddress,
        agentKey,
        agentId,
        agentCount,
        nullifier,
        proofExpiresAt,
        daysUntilExpiry,
        isExpiringSoon,
        error: "Agent not verified on-chain",
      };
    }

    // 6. Proof freshness: an expired proof does not verify.
    if (!isProofFresh) {
      return {
        valid: false,
        agentAddress: signerAddress,
        agentKey,
        agentId,
        agentCount,
        nullifier,
        proofExpiresAt,
        daysUntilExpiry,
        isExpiringSoon,
        error: "Agent's human proof has expired",
      };
    }

    // 7. Proof provider must be Self Protocol's
    if (this.requireSelfProvider && agentId > 0n) {
      let selfProvider: string;
      try {
        selfProvider = await this.getSelfProviderAddress();
      } catch {
        return {
          valid: false,
          agentAddress: signerAddress,
          agentKey,
          agentId,
          agentCount,
          nullifier,
          proofExpiresAt,
          daysUntilExpiry,
          isExpiringSoon,
          error: "Unable to verify proof provider — RPC error",
        };
      }
      if (providerAddress.toLowerCase() !== selfProvider.toLowerCase()) {
        return {
          valid: false,
          agentAddress: signerAddress,
          agentKey,
          agentId,
          agentCount,
          nullifier,
          proofExpiresAt,
          daysUntilExpiry,
          isExpiringSoon,
          error: "Agent was not verified by Self — proof provider mismatch",
        };
      }
    }

    // 8. Sybil resistance: reject if human has too many agents
    if (
      this.maxAgentsPerHuman > 0 &&
      agentCount > BigInt(this.maxAgentsPerHuman)
    ) {
      return {
        valid: false,
        agentAddress: signerAddress,
        agentKey,
        agentId,
        agentCount,
        nullifier,
        proofExpiresAt,
        daysUntilExpiry,
        isExpiringSoon,
        error: `Human has ${agentCount} agents (max ${this.maxAgentsPerHuman})`,
      };
    }

    // 9. Credentials (if requested)
    let credentials: AgentCredentials | undefined;
    if (this.includeCredentials && agentId > 0n) {
      credentials = await this.fetchCredentials(agentId);
    }
    let ofacClear: boolean | undefined;
    if (credentials) {
      // undefined on a failed read, which requireOFACPassed rejects below.
      ofacClear = await isOfacClear(
        this.registry,
        agentId,
        credentials.ofac,
      ).catch(() => undefined);
    }

    // 10. Credential requirements. Fail closed when a credential policy is
    // configured but the credentials could not be read.
    if (this.hasCredentialPolicy && !credentials) {
      return {
        valid: false,
        agentAddress: signerAddress,
        agentKey,
        agentId,
        agentCount,
        nullifier,
        proofExpiresAt,
        daysUntilExpiry,
        isExpiringSoon,
        error: "Agent credentials unavailable",
      };
    }

    if (credentials) {
      if (
        this.minimumAge != null &&
        credentials.olderThan < BigInt(this.minimumAge)
      ) {
        return {
          valid: false,
          agentAddress: signerAddress,
          agentKey,
          agentId,
          agentCount,
          nullifier,
          credentials,
          proofExpiresAt,
          daysUntilExpiry,
          isExpiringSoon,
          error: `Agent's human does not meet minimum age (required: ${this.minimumAge}, got: ${credentials.olderThan})`,
        };
      }

      if (this.requireOFACPassed && ofacClear !== true) {
        return {
          valid: false,
          agentAddress: signerAddress,
          agentKey,
          agentId,
          agentCount,
          nullifier,
          credentials,
          proofExpiresAt,
          daysUntilExpiry,
          isExpiringSoon,
          ofacClear,
          error:
            ofacClear === undefined
              ? "Agent OFAC screening status unavailable"
              : "Agent's human did not pass OFAC screening",
        };
      }

      if (this.allowedNationalities && this.allowedNationalities.length > 0) {
        if (!this.allowedNationalities.includes(credentials.nationality)) {
          return {
            valid: false,
            agentAddress: signerAddress,
            agentKey,
            agentId,
            agentCount,
            nullifier,
            credentials,
            proofExpiresAt,
            daysUntilExpiry,
            isExpiringSoon,
            error: `Nationality "${credentials.nationality}" not in allowed list`,
          };
        }
      }
    }

    // 11. Rate limiting (per-agent, in-memory sliding window)
    if (this.rateLimiter) {
      const limited = this.rateLimiter.check(signerAddress);
      if (limited) {
        return {
          valid: false,
          agentAddress: signerAddress,
          agentKey,
          agentId,
          agentCount,
          nullifier,
          credentials,
          proofExpiresAt,
          daysUntilExpiry,
          isExpiringSoon,
          error: limited.error,
          retryAfterMs: limited.retryAfterMs,
        };
      }
    }

    return {
      valid: true,
      agentAddress: signerAddress,
      agentKey,
      agentId,
      agentCount,
      nullifier,
      credentials,
      ofacClear,
      proofExpiresAt,
      daysUntilExpiry,
      isExpiringSoon,
    };
  }

  /**
   * Read on-chain agent status, cached per agent key for `cacheTtlMs`
   * (no cache reads or writes when `cacheTtlMs` is 0).
   * Sybil and provider fields are only fetched when those checks are enabled.
   *
   * @param agentKey - bytes32 agent key.
   * @returns Registration, freshness, sybil, provider and expiry data.
   * @throws If an RPC call fails.
   */
  private async checkOnChain(agentKey: string): Promise<{
    isVerified: boolean;
    isProofFresh: boolean;
    agentId: bigint;
    agentCount: bigint;
    nullifier: bigint;
    providerAddress: string;
    proofExpiresAtTimestamp: bigint;
  }> {
    const cached = this.cacheTtlMs > 0 ? this.cache.get(agentKey) : undefined;
    if (cached && cached.expiresAt > Date.now()) {
      return {
        isVerified: cached.isVerified,
        isProofFresh: cached.isProofFresh,
        agentId: cached.agentId,
        agentCount: cached.agentCount,
        nullifier: cached.nullifier,
        providerAddress: cached.providerAddress,
        proofExpiresAtTimestamp: cached.proofExpiresAtTimestamp,
      };
    }

    const [isVerified, agentId] = await Promise.all([
      this.registry.isVerifiedAgent(agentKey),
      this.registry.getAgentId(agentKey),
    ]);

    let agentCount = 0n;
    let nullifier = 0n;
    let providerAddress = "";
    let isProofFresh = false;
    let proofExpiresAtTimestamp = 0n;
    if (agentId > 0n) {
      const promises: Promise<unknown>[] = [];

      promises.push(
        this.registry.isProofFresh(agentId).then((fresh) => {
          isProofFresh = fresh;
        }),
      );

      promises.push(
        this.registry.proofExpiresAt(agentId).then((ts) => {
          proofExpiresAtTimestamp = ts;
        }),
      );

      if (this.maxAgentsPerHuman > 0) {
        promises.push(
          this.registry.getHumanNullifier(agentId).then(async (n: bigint) => {
            nullifier = n;
            agentCount = await this.registry.getAgentCountForHuman(n);
          }),
        );
      }

      if (this.requireSelfProvider) {
        promises.push(
          this.registry.getProofProvider(agentId).then((addr) => {
            providerAddress = addr;
          }),
        );
      }

      await Promise.all(promises);
    }

    if (this.cacheTtlMs > 0) {
      this.cache.set(agentKey, {
        isVerified,
        isProofFresh,
        agentId,
        agentCount,
        nullifier,
        providerAddress,
        proofExpiresAtTimestamp,
        expiresAt: Date.now() + this.cacheTtlMs,
      });
    }

    return {
      isVerified,
      isProofFresh,
      agentId,
      agentCount,
      nullifier,
      providerAddress,
      proofExpiresAtTimestamp,
    };
  }

  /**
   * Get Self Protocol's own proof provider address from the registry.
   *
   * Cached for the same `cacheTtlMs` as agent status (not cached when it is
   * 0): the result decides whether an agent's provider is accepted, so a
   * provider change on the registry is picked up within the same window.
   *
   * @returns The provider address.
   * @throws If the RPC call fails (callers fail closed).
   */
  private async getSelfProviderAddress(): Promise<string> {
    if (
      this.cacheTtlMs > 0 &&
      this.selfProviderCache &&
      this.selfProviderCache.expiresAt > Date.now()
    ) {
      return this.selfProviderCache.address;
    }

    // No try/catch — let RPC errors propagate to fail closed
    const address: string = await this.registry.selfProofProvider();
    if (this.cacheTtlMs > 0) {
      this.selfProviderCache = {
        address,
        expiresAt: Date.now() + this.cacheTtlMs,
      };
    }
    return address;
  }

  /**
   * Fetch ZK-attested credentials for an agent, filling missing fields with empty values.
   * Not cached, so a failed read is retried on the next verification.
   *
   * @param agentId - On-chain agent ID.
   * @returns The credentials, or undefined if the call fails or returns nothing.
   */
  private async fetchCredentials(
    agentId: bigint,
  ): Promise<AgentCredentials | undefined> {
    try {
      // Guard against a null/undefined decode as well as a thrown error.
      const raw = (await this.registry.getAgentCredentials(agentId)) as
        | Awaited<ReturnType<TypedRegistryContract["getAgentCredentials"]>>
        | null
        | undefined;
      if (raw == null) return undefined;
      return {
        issuingState: raw.issuingState ?? "",
        name: raw.name ?? [],
        idNumber: raw.idNumber ?? "",
        nationality: raw.nationality ?? "",
        dateOfBirth: raw.dateOfBirth ?? "",
        gender: raw.gender ?? "",
        expiryDate: raw.expiryDate ?? "",
        olderThan: raw.olderThan ?? 0n,
        ofac: raw.ofac ?? [false, false, false],
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Clear the on-chain status, Self provider and replay caches.
   * Clearing the replay cache lets already-seen signatures through again until they age out.
   */
  clearCache(): void {
    this.cache.clear();
    this.selfProviderCache = null;
    this.replayCache.clear();
    this.replaySignerCounts.clear();
    this.pendingReplayKeys.clear();
  }

  /**
   * Whether a signer + message is already accepted (live entry) or in flight.
   * Read-only: does not use cache capacity or the signer's quota.
   *
   * @param key - Signer + signed message hash.
   * @returns True if the request must be rejected as a replay.
   */
  private isReplay(key: string): boolean {
    if (this.pendingReplayKeys.has(key)) return true;
    const existing = this.replayCache.get(key);
    return existing !== undefined && existing.expiresAt >= Date.now();
  }

  /**
   * Record an accepted request in the replay cache.
   *
   * Called after the agent checks pass. Synchronous, so the checks and the
   * insert cannot interleave with another `verify()` call. Expired entries
   * are pruned when the cache or the signer's quota is full; live entries are
   * never evicted, and the request is rejected instead.
   *
   * @param signer - Signer key (recovered address or Ed25519 public key).
   * @param key - Signer + signed message hash.
   * @param ts - Signed timestamp (ms); the entry lives through `ts + maxAgeMs`.
   * @returns null once recorded, "Replay detected" if the key is already a
   *   live entry, "Replay cache full" if no slot is free, or "Replay cache
   *   signer limit reached" if the signer holds
   *   `replayCacheMaxEntriesPerSigner` live entries.
   */
  private recordReplay(signer: string, key: string, ts: number): string | null {
    const now = Date.now();
    const existing = this.replayCache.get(key);
    if (existing) {
      if (existing.expiresAt >= now) return "Replay detected";
      this.deleteReplayEntry(key, existing);
    }

    if (
      (this.replaySignerCounts.get(signer) ?? 0) >=
        this.replayCacheMaxEntriesPerSigner ||
      this.replayCache.size >= this.replayCacheMaxEntries
    ) {
      this.pruneReplayCache(now);
      if (this.replayCache.size >= this.replayCacheMaxEntries) {
        return "Replay cache full";
      }
      if (
        (this.replaySignerCounts.get(signer) ?? 0) >=
        this.replayCacheMaxEntriesPerSigner
      ) {
        return "Replay cache signer limit reached";
      }
    }

    this.replayCache.set(key, { expiresAt: ts + this.maxAgeMs, signer });
    this.replaySignerCounts.set(
      signer,
      (this.replaySignerCounts.get(signer) ?? 0) + 1,
    );
    return null;
  }

  /**
   * Remove a replay entry and decrement its signer's count, dropping the
   * count when it reaches zero so the map only holds signers with entries.
   *
   * @param key - Replay key of the entry.
   * @param entry - The entry currently stored under `key`.
   */
  private deleteReplayEntry(key: string, entry: ReplayEntry): void {
    this.replayCache.delete(key);
    const count = (this.replaySignerCounts.get(entry.signer) ?? 0) - 1;
    if (count > 0) {
      this.replaySignerCounts.set(entry.signer, count);
    } else {
      this.replaySignerCounts.delete(entry.signer);
    }
  }

  /**
   * Drop replay entries whose signed timestamp is no longer accepted.
   *
   * @param now - Current time in ms.
   */
  private pruneReplayCache(now: number): void {
    for (const [key, entry] of this.replayCache) {
      if (entry.expiresAt < now) {
        this.deleteReplayEntry(key, entry);
      }
    }
  }

  /**
   * Express/Connect middleware that verifies agent requests.
   *
   * Adds `req.agent` ({@link VerifiedAgent}) on success. Returns 401 on
   * failure, 429 when rate limited, 503 when the on-chain lookup fails.
   *
   * The signature covers the exact request body bytes, so the middleware needs
   * the raw body: set `req.rawBody` (string or Buffer), or leave `req.body` as
   * a string/Buffer (e.g. `express.text()` / `express.raw()`). A parsed JSON
   * body is never re-serialised; requests that have a body but no raw body get
   * a 500 and a console error explaining the fix. See the class example for
   * the `express.json({ verify })` setup.
   *
   * @returns An `(req, res, next)` middleware. Responds 401 `{error}` for missing
   *   headers or failed verification, 429 `{error, retryAfterMs}` when rate
   *   limited, 500 `{error}` when the raw body is unavailable, 503 `{error}`
   *   (and logs) when verification itself fails (e.g. an RPC error).
   */
  auth() {
    type MiddlewareReq = {
      headers?: Record<string, unknown>;
      method?: string;
      originalUrl?: string;
      url?: string;
      rawBody?: unknown;
      body?: unknown;
      agent?: VerifiedAgent;
    };
    type MiddlewareRes = {
      status: (code: number) => {
        json: (payload: Record<string, unknown>) => void;
      };
    };
    type MiddlewareNext = () => void;

    return async (
      req: MiddlewareReq,
      res: MiddlewareRes,
      next: MiddlewareNext,
    ) => {
      const signatureHeader = req.headers?.[HEADERS.SIGNATURE];
      const timestampHeader = req.headers?.[HEADERS.TIMESTAMP];
      const keytypeHeader = req.headers?.[HEADERS.KEYTYPE];
      const keyHeader = req.headers?.[HEADERS.KEY];
      const signature =
        typeof signatureHeader === "string" ? signatureHeader : undefined;
      const timestamp =
        typeof timestampHeader === "string" ? timestampHeader : undefined;
      const keytype =
        typeof keytypeHeader === "string" ? keytypeHeader : undefined;
      const agentKey = typeof keyHeader === "string" ? keyHeader : undefined;

      if (!signature || !timestamp) {
        res.status(401).json({ error: "Missing agent authentication headers" });
        return;
      }

      const method = typeof req.method === "string" ? req.method : "GET";
      const url =
        typeof req.originalUrl === "string"
          ? req.originalUrl
          : typeof req.url === "string"
            ? req.url
            : "/";
      const raw = req.rawBody ?? req.body;
      let body: string | undefined;
      if (typeof raw === "string") {
        body = raw;
      } else if (Buffer.isBuffer(raw)) {
        body = raw.toString("utf8");
      } else if (hasRequestBody(req.headers)) {
        // Re-serialising a parsed body (JSON.stringify(req.body)) rarely
        // reproduces the signed bytes, so refuse instead of failing obscurely.
        console.error(
          "[SelfAgentVerifier] auth() needs the raw request body to verify the " +
            "signature. Keep it with express.json({ verify: (req, _res, buf) => " +
            "{ req.rawBody = buf; } }), or use express.text() / express.raw().",
        );
        res.status(500).json({
          error: "Raw request body unavailable for signature verification",
        });
        return;
      }

      let result: VerificationResult;
      try {
        result = await this.verify({
          signature,
          timestamp,
          method,
          url,
          body,
          keytype,
          agentKey,
        });
      } catch (err) {
        // verify() throws on RPC failures; answer instead of leaving the
        // request hanging (Express 4 does not catch async rejections).
        console.error("[SelfAgentVerifier] auth() verification failed:", err);
        res.status(503).json({
          error: "Agent verification unavailable, try again later",
        });
        return;
      }

      if (!result.valid) {
        const status = result.retryAfterMs ? 429 : 401;
        const body: Record<string, unknown> = { error: result.error };
        if (result.retryAfterMs) {
          body.retryAfterMs = result.retryAfterMs;
        }
        res.status(status).json(body);
        return;
      }

      req.agent = {
        address: result.agentAddress,
        agentKey: result.agentKey,
        agentId: result.agentId,
        agentCount: result.agentCount,
        nullifier: result.nullifier,
        credentials: result.credentials,
        ofacClear: result.ofacClear,
      };
      next();
    };
  }

  /**
   * Alias of `auth()`.
   *
   * @deprecated Use `auth()` instead.
   * @returns The same middleware as `auth()`.
   */
  expressMiddleware() {
    return this.auth();
  }
}

/**
 * Check whether the request headers announce a body.
 *
 * Needed because body parsers set `req.body = {}` even when there is none.
 *
 * @param headers - Lower-cased request headers.
 * @returns True if `transfer-encoding` is set or `content-length` is non-zero.
 */
function hasRequestBody(headers: Record<string, unknown> | undefined): boolean {
  const length = headers?.["content-length"];
  return (
    headers?.["transfer-encoding"] !== undefined ||
    (length !== undefined && length !== "0")
  );
}

// ── Standalone verifyAgent(): lightweight proof-expiry-aware check ──────────

/**
 * Build a re-authentication URL for renewing an expired (or soon-to-expire)
 * human proof.
 *
 * The API-only service has no hosted re-auth page, so this points at the
 * `GET /api/agent/refresh` entry point: it mints the proof-refresh deep link
 * server-side (deriving the config from the agent's on-chain configId) and
 * 302-redirects to the Self universal link. Opening it on mobile launches the
 * Self app; on desktop the Self redirect page shows a scannable QR. The human
 * scans to renew the proof; completion is detected on-chain. Override the host
 * with `reauthBaseUrl` if you front the API on a different domain.
 *
 * Exported for unit testing the URL contract; not re-exported from the package
 * entry point, so it stays out of the public API surface.
 *
 * @param agentId - On-chain agent ID.
 * @param options - `chainId`, `registryAddress` and optional `reauthBaseUrl` host override.
 * @returns `<base>/api/agent/refresh?agentId=..&chainId=..&registry=..`.
 */
export function buildReauthUrl(
  agentId: bigint,
  options: { chainId: number; registryAddress: string; reauthBaseUrl?: string },
): string {
  const base = options.reauthBaseUrl ?? REAUTH_BASE_URL;
  return `${base}/api/agent/refresh?agentId=${agentId}&chainId=${options.chainId}&registry=${options.registryAddress}`;
}

/**
 * Standalone proof-expiry-aware agent verification.
 *
 * Unlike `SelfAgentVerifier.verify()` (which validates request signatures),
 * this function performs a direct on-chain lookup to answer the question:
 * "does this agent currently hold a valid, non-expired human proof?"
 * Freshness comes from the registry's `isProofFresh` (not the local clock),
 * so verified = hasHumanProof && isProofFresh, as everywhere else.
 *
 * It is the recommended entry point for ERC-8004 compliance checks when
 * you already trust the agent's identity (e.g., during off-chain enrollment
 * or administrative tooling).
 *
 * @param agentKey - The agent's bytes32 on-chain key (zero-padded address, or Ed25519 public key).
 * @param options.network - "mainnet" (default) or "testnet"; sets the registry, chain ID and RPC.
 * @param options.registryAddress - Override the network's registry (custom deployments).
 * @param options.chainId - Override the chain ID used in the reauth URL.
 * @param options.reauthBaseUrl - Override the host of the reauth URL.
 * @param rpcUrl - RPC endpoint (default: the RPC of the network whose registry matches, else the network's).
 *
 * @returns A {@link VerifyResult} discriminated union:
 *   - `{ verified: true, agentId, expiresAt }` — active proof
 *   - `{ verified: false, reason: 'NOT_REGISTERED' }` — unknown key
 *   - `{ verified: false, reason: 'NO_HUMAN_PROOF' }` — key registered but no proof
 *   - `{ verified: false, reason: 'PROOF_EXPIRED', expiredAt, reauthUrl }` — proof lapsed
 * @throws TypeError if `agentKey` is not 0x + 64 hex chars; any RPC error.
 */
export async function verifyAgent(
  agentKey: string,
  options: {
    network?: NetworkName;
    chainId?: number;
    registryAddress?: string;
    reauthBaseUrl?: string;
  } = {},
  rpcUrl?: string,
): Promise<VerifyResult> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(agentKey)) {
    throw new TypeError(
      `agentKey must be a 0x-prefixed 32-byte hex string; received "${agentKey}"`,
    );
  }

  const network = options.network ?? DEFAULT_NETWORK;
  const target = {
    chainId: options.chainId ?? CHAIN_IDS[network],
    registryAddress:
      options.registryAddress ?? NETWORKS[network].registryAddress,
    reauthBaseUrl: options.reauthBaseUrl,
  };
  const resolvedRpcUrl =
    rpcUrl ??
    Object.values(NETWORKS).find(
      (n) =>
        n.registryAddress.toLowerCase() ===
        target.registryAddress.toLowerCase(),
    )?.rpcUrl ??
    NETWORKS[network].rpcUrl;

  const provider = new ethers.JsonRpcProvider(resolvedRpcUrl);
  const registry = typedRegistry(target.registryAddress, provider);

  const agentId = await registry.getAgentId(agentKey);
  if (agentId === 0n) {
    return { verified: false, reason: "NOT_REGISTERED" };
  }

  const hasProof = await registry.hasHumanProof(agentId);
  if (!hasProof) {
    return { verified: false, reason: "NO_HUMAN_PROOF" };
  }

  // The registry's isProofFresh is authoritative (verified = hasHumanProof &&
  // isProofFresh); proofExpiresAt is only reported. An unset (0) expiry is
  // not fresh on-chain, so it surfaces as PROOF_EXPIRED with the Unix epoch.
  const [fresh, expiresAtSecs] = await Promise.all([
    registry.isProofFresh(agentId),
    registry.proofExpiresAt(agentId),
  ]);
  if (!fresh) {
    return {
      verified: false,
      reason: "PROOF_EXPIRED",
      expiredAt: new Date(Number(expiresAtSecs) * 1000),
      reauthUrl: buildReauthUrl(agentId, target),
    };
  }

  return {
    verified: true,
    agentId,
    expiresAt:
      expiresAtSecs > 0n ? new Date(Number(expiresAtSecs) * 1000) : null,
  };
}
