// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/** Tests for the security store (lib/security-store) in memory and Upstash modes. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ── Memory mode tests ───────────────────────────────────────────────────────

describe("securityStore (memory mode)", () => {
  let securityStoreMode: typeof import("@/lib/security-store").securityStoreMode;
  let setIfAbsentWithTtl: typeof import("@/lib/security-store").setIfAbsentWithTtl;
  let incrementWithWindow: typeof import("@/lib/security-store").incrementWithWindow;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
    // Suppress the console.warn about missing Upstash config
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await import("@/lib/security-store");
    securityStoreMode = mod.securityStoreMode;
    setIfAbsentWithTtl = mod.setIfAbsentWithTtl;
    incrementWithWindow = mod.incrementWithWindow;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("reports memory mode without env vars", () => {
    expect(securityStoreMode()).toBe("memory");
  });

  it("does not call fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      await setIfAbsentWithTtl("mem-no-fetch", 60000);
      await incrementWithWindow("mem-no-fetch-counter", 60000);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("setIfAbsentWithTtl: returns true on the first insert", async () => {
    const result = await setIfAbsentWithTtl("mem-test-1", 60000);
    expect(result).toBe(true);
  });

  it("setIfAbsentWithTtl: returns false for a duplicate key", async () => {
    await setIfAbsentWithTtl("mem-test-dup", 60000);
    const result = await setIfAbsentWithTtl("mem-test-dup", 60000);
    expect(result).toBe(false);
  });

  it("setIfAbsentWithTtl: allows a re-insert once the TTL expires", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);

    await setIfAbsentWithTtl("mem-test-ttl", 100);
    expect(await setIfAbsentWithTtl("mem-test-ttl", 100)).toBe(false);

    vi.setSystemTime(now + 200);
    expect(await setIfAbsentWithTtl("mem-test-ttl", 100)).toBe(true);
  });

  it("incrementWithWindow: increments the count on each call", async () => {
    const first = await incrementWithWindow("mem-counter-1", 60000);
    expect(first.count).toBe(1);

    const second = await incrementWithWindow("mem-counter-1", 60000);
    expect(second.count).toBe(2);

    const third = await incrementWithWindow("mem-counter-1", 60000);
    expect(third.count).toBe(3);
  });

  it("incrementWithWindow: resets the count once the window expires", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);

    await incrementWithWindow("mem-counter-reset", 100);
    await incrementWithWindow("mem-counter-reset", 100);
    expect((await incrementWithWindow("mem-counter-reset", 100)).count).toBe(3);

    vi.setSystemTime(now + 200);
    const result = await incrementWithWindow("mem-counter-reset", 100);
    expect(result.count).toBe(1);
  });

  it("incrementWithWindow: reports a ttlMs that shrinks as the window elapses", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);

    const first = await incrementWithWindow("mem-counter-ttl", 10000);
    expect(first.ttlMs).toBe(10000);

    vi.setSystemTime(now + 3000);
    const second = await incrementWithWindow("mem-counter-ttl", 10000);
    expect(second.ttlMs).toBeLessThanOrEqual(7000);
    expect(second.ttlMs).toBeGreaterThanOrEqual(6000);
  });

  it("setIfAbsentWithTtl: clamps ttlMs to at least 1", async () => {
    const result = await setIfAbsentWithTtl("mem-test-clamp", 0);
    expect(result).toBe(true);
  });
});

// ── Upstash mode tests ──────────────────────────────────────────────────────

describe("securityStore (upstash mode)", () => {
  let securityStoreMode: typeof import("@/lib/security-store").securityStoreMode;
  let setIfAbsentWithTtl: typeof import("@/lib/security-store").setIfAbsentWithTtl;
  let incrementWithWindow: typeof import("@/lib/security-store").incrementWithWindow;
  let SecurityStoreUnavailableError: typeof import("@/lib/security-store").SecurityStoreUnavailableError;
  let fetchMock: ReturnType<typeof vi.fn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://fake-upstash.example.com");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "fake-token");

    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const mod = await import("@/lib/security-store");
    securityStoreMode = mod.securityStoreMode;
    setIfAbsentWithTtl = mod.setIfAbsentWithTtl;
    incrementWithWindow = mod.incrementWithWindow;
    SecurityStoreUnavailableError = mod.SecurityStoreUnavailableError;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /**
   * Queue one Upstash REST reply.
   *
   * @param body - JSON body, or a raw string for a non-JSON body.
   * @param status - HTTP status (default 200).
   */
  function reply(body: unknown, status = 200): void {
    fetchMock.mockResolvedValueOnce(
      new Response(typeof body === "string" ? body : JSON.stringify(body), {
        status,
      }),
    );
  }

  /** Assert that nothing logged so far contains the configured URL or token. */
  function expectNoSecretsLogged(): void {
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain("fake-token");
    expect(logged).not.toContain("fake-upstash");
  }

  it("reports upstash mode with env vars", () => {
    expect(securityStoreMode()).toBe("upstash");
  });

  it("setIfAbsentWithTtl: returns true when Upstash responds OK", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ result: "OK" }), { status: 200 }),
    );

    const result = await setIfAbsentWithTtl("upstash-key-1", 5000);
    expect(result).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://fake-upstash.example.com",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(["SET", "upstash-key-1", "1", "NX", "PX", "5000"]),
      }),
    );
  });

  it("setIfAbsentWithTtl: returns false for duplicate (null result)", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ result: null }), { status: 200 }),
    );

    const result = await setIfAbsentWithTtl("upstash-key-dup", 5000);
    expect(result).toBe(false);
  });

  it("incrementWithWindow: creates the key with its TTL before incrementing", async () => {
    for (const result of ["OK", 1, 59000]) {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ result }), { status: 200 }),
      );
    }

    const result = await incrementWithWindow("upstash-counter", 60000);
    expect(result).toEqual({ count: 1, ttlMs: 59000 });
    const commands = fetchMock.mock.calls.map(
      ([, init]) => JSON.parse((init as RequestInit).body as string) as unknown,
    );
    // TTL is set atomically with key creation, so no key can live forever.
    expect(commands).toEqual([
      ["SET", "upstash-counter", "0", "NX", "PX", "60000"],
      ["INCR", "upstash-counter"],
      ["PTTL", "upstash-counter"],
    ]);
  });

  it("sends every command with a timeout signal", async () => {
    reply({ result: "OK" });
    await setIfAbsentWithTtl("upstash-signal", 5000);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  describe("fails closed when Upstash is unavailable", () => {
    const failures: [string, () => void][] = [
      ["fetch throws", () => fetchMock.mockRejectedValueOnce(new Error("x"))],
      [
        "fetch times out",
        () =>
          fetchMock.mockRejectedValueOnce(
            new DOMException("timed out", "TimeoutError"),
          ),
      ],
      ["HTTP 500", () => reply({ error: "internal" }, 500)],
      ["a non-JSON body", () => reply("<html>bad gateway</html>")],
      ["an error body with status 200", () => reply({ error: "ERR" })],
      ["a body without a result", () => reply({})],
    ];

    for (const [name, fail] of failures) {
      it(`setIfAbsentWithTtl throws on ${name}`, async () => {
        fail();
        await expect(
          setIfAbsentWithTtl("upstash-down", 5000),
        ).rejects.toBeInstanceOf(SecurityStoreUnavailableError);
        expectNoSecretsLogged();
      });

      it(`incrementWithWindow throws on ${name}`, async () => {
        fail();
        await expect(
          incrementWithWindow("upstash-down-counter", 60000),
        ).rejects.toBeInstanceOf(SecurityStoreUnavailableError);
        expectNoSecretsLogged();
      });
    }

    it("setIfAbsentWithTtl never claims keys in process memory", async () => {
      // Two failures for the same key: both must throw, neither may report
      // the key as freshly inserted.
      fetchMock.mockRejectedValue(new Error("network error"));
      for (let i = 0; i < 2; i++) {
        await expect(
          setIfAbsentWithTtl("upstash-no-memory", 5000),
        ).rejects.toBeInstanceOf(SecurityStoreUnavailableError);
      }
    });

    it("setIfAbsentWithTtl throws on an unexpected SET result", async () => {
      reply({ result: "QUEUED" });
      await expect(
        setIfAbsentWithTtl("upstash-odd", 5000),
      ).rejects.toBeInstanceOf(SecurityStoreUnavailableError);
    });

    it("incrementWithWindow throws when a later command fails", async () => {
      reply({ result: "OK" });
      reply({ error: "internal" }, 500);
      await expect(
        incrementWithWindow("upstash-incr-fail", 60000),
      ).rejects.toBeInstanceOf(SecurityStoreUnavailableError);
    });

    it("incrementWithWindow throws on a non-integer count or TTL", async () => {
      reply({ result: "OK" });
      reply({ result: null });
      await expect(
        incrementWithWindow("upstash-null-count", 60000),
      ).rejects.toBeInstanceOf(SecurityStoreUnavailableError);

      reply({ result: "OK" });
      reply({ result: 1 });
      reply({ result: "soon" });
      await expect(
        incrementWithWindow("upstash-bad-ttl", 60000),
      ).rejects.toBeInstanceOf(SecurityStoreUnavailableError);
    });

    it("names the failure class without the response body", async () => {
      reply({ error: "ERR detail" }, 503);
      const err = await setIfAbsentWithTtl("upstash-msg", 5000).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(SecurityStoreUnavailableError);
      expect((err as Error).message).toBe(
        "Security store unavailable: http 503",
      );
    });
  });
});
