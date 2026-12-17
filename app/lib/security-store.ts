// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/**
 * Key/value store for rate limits and replay guards.
 *
 * Uses Upstash Redis (REST) when UPSTASH_REDIS_REST_URL/TOKEN are set,
 * otherwise an in-memory map that is per-instance and lost on cold start
 * (local development only).
 *
 * When Upstash is configured the store fails closed: a failed command
 * (network error, timeout, non-2xx, `error` body or malformed result) throws
 * {@link SecurityStoreUnavailableError} and never falls back to memory, so
 * replay guards and caps stay shared across instances. Callers turn the error
 * into a retryable response (see lib/rate-limit.ts and lib/visa-auth.ts).
 */

/** In-memory counter for one window. */
type CounterEntry = { count: number; expiresAt: number };

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || "";
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || "";
const USE_UPSTASH = Boolean(UPSTASH_URL && UPSTASH_TOKEN);

if (!USE_UPSTASH && typeof process !== "undefined") {
  console.warn(
    "[security-store] UPSTASH_REDIS_REST_URL/TOKEN not set — " +
      "rate limiting and replay protection will use in-memory fallback. " +
      "This does not persist across serverless invocations or scale across instances.",
  );
}

/**
 * Per-command timeout for Upstash REST calls. A healthy call takes tens of
 * ms; an outage should fail the request quickly rather than hold it until
 * the platform timeout (incrementWithWindow makes three sequential calls).
 */
const UPSTASH_TIMEOUT_MS = 2_000;

/**
 * Thrown when Upstash is configured but a command did not complete.
 *
 * The message names the failure class only (never the URL, token or
 * response body), so it is safe to log.
 */
export class SecurityStoreUnavailableError extends Error {
  /**
   * @param reason - Short failure class, e.g. "timeout" or "http 500".
   */
  constructor(reason: string) {
    super(`Security store unavailable: ${reason}`);
    this.name = "SecurityStoreUnavailableError";
  }
}

/** globalThis slots that keep the memory maps alive across dev hot reloads. */
type GlobalState = typeof globalThis & {
  __selfMemorySet?: Map<string, number>;
  __selfMemoryCounters?: Map<string, CounterEntry>;
};

const g = globalThis as GlobalState;
const memorySet = g.__selfMemorySet || new Map<string, number>();
const memoryCounters =
  g.__selfMemoryCounters || new Map<string, CounterEntry>();
g.__selfMemorySet = memorySet;
g.__selfMemoryCounters = memoryCounters;

/**
 * Read the current time.
 *
 * @returns Milliseconds since the epoch.
 */
function nowMs(): number {
  return Date.now();
}

/**
 * Drop expired entries from both in-memory maps.
 *
 * @param now - Current time in ms.
 */
function cleanupMemory(now: number): void {
  for (const [key, exp] of memorySet.entries()) {
    if (exp <= now) memorySet.delete(key);
  }
  for (const [key, entry] of memoryCounters.entries()) {
    if (entry.expiresAt <= now) memoryCounters.delete(key);
  }
}

/**
 * Run one Redis command through the Upstash REST API.
 *
 * @param command - Command and arguments, e.g. ["INCR", key].
 * @returns The command's `result` field.
 * @throws {SecurityStoreUnavailableError} On a network error, timeout,
 *   non-2xx response, unparseable body or an `error` in the response body.
 */
async function runUpstashCommand(
  command: (string | number)[],
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(UPSTASH_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${UPSTASH_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(command),
      cache: "no-store",
      signal: AbortSignal.timeout(UPSTASH_TIMEOUT_MS),
    });
  } catch (err) {
    // Only the error class is reported: fetch errors can embed the URL.
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    throw unavailable(command, timedOut ? "timeout" : "network error");
  }

  if (!res.ok) throw unavailable(command, `http ${res.status}`);

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw unavailable(command, "malformed response");
  }
  if (typeof data !== "object" || data === null) {
    throw unavailable(command, "malformed response");
  }
  // The error text is not logged: it can echo command arguments.
  if ("error" in data) throw unavailable(command, "error response");
  if (!("result" in data)) throw unavailable(command, "malformed response");
  return data.result;
}

/**
 * Log a store failure and build the error to throw.
 *
 * @param command - The failed command; only its name is logged.
 * @param reason - Short failure class.
 * @returns The error for the caller to throw.
 */
function unavailable(
  command: (string | number)[],
  reason: string,
): SecurityStoreUnavailableError {
  console.error(
    `[security-store] Upstash ${String(command[0])} failed (${reason}); failing closed`,
  );
  return new SecurityStoreUnavailableError(reason);
}

/**
 * Parse an integer Redis reply.
 *
 * @param command - Command that produced the reply (for the error log).
 * @param value - Reply value (Upstash returns integers as JSON numbers).
 * @returns The integer.
 * @throws {SecurityStoreUnavailableError} If the reply is not an integer.
 */
function integerResult(command: (string | number)[], value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw unavailable(command, "malformed result");
  }
  return value;
}

/**
 * Report which backend is configured.
 *
 * @returns "upstash" when Upstash credentials are set, otherwise "memory".
 */
export function securityStoreMode(): "upstash" | "memory" {
  return USE_UPSTASH ? "upstash" : "memory";
}

/**
 * Set a key only if it is absent, with a TTL (replay guard).
 *
 * Atomic on Upstash (SET NX PX); best-effort per-instance in memory.
 *
 * @param key - Key to claim.
 * @param ttlMs - Time to live in ms (floored, minimum 1).
 * @returns True if the key was inserted, false if it already existed.
 * @throws {SecurityStoreUnavailableError} If Upstash is configured and the
 *   command fails; the key must then be treated as not claimed.
 */
export async function setIfAbsentWithTtl(
  key: string,
  ttlMs: number,
): Promise<boolean> {
  const ttl = Math.max(1, Math.floor(ttlMs));

  if (USE_UPSTASH) {
    const command = ["SET", key, "1", "NX", "PX", String(ttl)];
    const result = await runUpstashCommand(command);
    if (result === "OK") return true;
    if (result === null) return false;
    throw unavailable(command, "malformed result");
  }

  const now = nowMs();
  cleanupMemory(now);
  const existingExp = memorySet.get(key);
  if (existingExp && existingExp > now) return false;
  memorySet.set(key, now + ttl);
  return true;
}

/**
 * Increment a fixed-window counter.
 *
 * The window starts at the first increment and the key expires when it ends.
 *
 * @param key - Counter key.
 * @param windowMs - Window length in ms (floored, minimum 1).
 * @returns `count` after this increment and `ttlMs` left in the window.
 * @throws {SecurityStoreUnavailableError} If Upstash is configured and any
 *   command fails; the hit must then be treated as over the limit.
 */
export async function incrementWithWindow(
  key: string,
  windowMs: number,
): Promise<{ count: number; ttlMs: number }> {
  const window = Math.max(1, Math.floor(windowMs));

  if (USE_UPSTASH) {
    // Create the key with its TTL first (INCR keeps an existing TTL), so a
    // crash between calls can never leave a counter that never expires.
    await runUpstashCommand(["SET", key, "0", "NX", "PX", String(window)]);
    const incr = ["INCR", key];
    const count = integerResult(incr, await runUpstashCommand(incr));
    if (count < 1) throw unavailable(incr, "malformed result");
    const pttl = ["PTTL", key];
    // PTTL is -1 (no TTL) or -2 (gone) in edge cases; report a full window.
    const ttl = integerResult(pttl, await runUpstashCommand(pttl));
    return { count, ttlMs: ttl > 0 ? ttl : window };
  }

  const now = nowMs();
  cleanupMemory(now);
  const existing = memoryCounters.get(key);
  if (!existing || existing.expiresAt <= now) {
    memoryCounters.set(key, { count: 1, expiresAt: now + window });
    return { count: 1, ttlMs: window };
  }

  existing.count += 1;
  memoryCounters.set(key, existing);
  return {
    count: existing.count,
    ttlMs: Math.max(0, existing.expiresAt - now),
  };
}
