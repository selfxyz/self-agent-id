// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/** Tests for the MCP authenticated-fetch egress policy (lib/mcp/egress). */

import { Buffer } from "node:buffer";
import type { LookupOptions } from "node:dns";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createServer as createTlsServer,
  type Server as TlsServer,
} from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const lookupMock = vi.fn();
vi.mock("node:dns/promises", () => ({ lookup: lookupMock }));

const {
  createPinnedLookup,
  fetchValidatedTarget,
  isBlockedAddress,
  validateAuthenticatedFetchUrl,
} = await import("@/lib/mcp/egress");

const PUBLIC_IP = [{ address: "93.184.216.34", family: 4 }];

describe("mcp egress policy", () => {
  beforeEach(() => {
    lookupMock.mockReset();
    lookupMock.mockResolvedValue(PUBLIC_IP);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects invalid URLs and non-http protocols", async () => {
    await expect(validateAuthenticatedFetchUrl("not-a-url")).resolves.toEqual({
      ok: false,
      error: "Invalid URL",
    });
    await expect(
      validateAuthenticatedFetchUrl("file:///etc/passwd"),
    ).resolves.toEqual({
      ok: false,
      error: "Only http:// and https:// URLs are allowed",
    });
  });

  it.each([
    // IPv4 literals in any URL-parser spelling
    "http://127.0.0.1:3000",
    "http://2130706433/",
    "http://0x7f.1/",
    "http://10.1.2.3:8080",
    "http://0.0.0.0/",
    "http://169.254.169.254/latest/meta-data/",
    // Shared, benchmarking, multicast and broadcast ranges
    "http://100.64.0.1/",
    "http://198.18.0.1/",
    "http://224.0.0.1/",
    "http://255.255.255.255/",
    // IPv6 literals keep brackets in URL.hostname
    "http://[::1]/",
    "http://[::]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:169.254.169.254]/",
    "http://[fd00:ec2::254]/",
    "http://[fe80::1]/",
    "http://[64:ff9b::7f00:1]/",
    "http://[fec0::1]/",
    "http://[ff02::1]/",
    // Names: trailing dots, single labels, reserved suffixes
    "http://localhost:3000/health",
    "http://localhost./",
    "http://metadata/",
    "http://metadata.google.internal./",
    "http://foo.localhost/",
  ])("blocks %s without DNS", async (url) => {
    const result = await validateAuthenticatedFetchUrl(url);
    expect(result.ok).toBe(false);
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it("blocks hostnames that resolve to private addresses", async () => {
    lookupMock.mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    const nip = await validateAuthenticatedFetchUrl("http://127.0.0.1.nip.io/");
    expect(nip.ok).toBe(false);
    expect(lookupMock).toHaveBeenCalledWith("127.0.0.1.nip.io", {
      all: true,
      verbatim: true,
    });

    // Any private address among several records is enough to block.
    lookupMock.mockResolvedValueOnce([
      { address: "93.184.216.34", family: 4 },
      { address: "::1", family: 6 },
    ]);
    expect(
      (await validateAuthenticatedFetchUrl("http://localtest.me/")).ok,
    ).toBe(false);
  });

  it("blocks hostnames that do not resolve", async () => {
    lookupMock.mockRejectedValueOnce(new Error("ENOTFOUND"));
    const result = await validateAuthenticatedFetchUrl("https://nope.example/");
    expect(result).toEqual({
      ok: false,
      error: 'Host "nope.example" could not be resolved',
    });
  });

  it("allows public hosts and IPs", async () => {
    await expect(
      validateAuthenticatedFetchUrl("https://example.com/"),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      validateAuthenticatedFetchUrl("http://[2606:4700::1111]/"),
    ).resolves.toMatchObject({ ok: true });
  });

  it("allows private-network targets with explicit override", async () => {
    vi.stubEnv("MCP_AUTH_FETCH_ALLOW_PRIVATE_NETWORKS", "true");
    await expect(
      validateAuthenticatedFetchUrl("http://127.0.0.1:3000"),
    ).resolves.toMatchObject({ ok: true });
  });

  it("enforces allowed-host list when configured", async () => {
    vi.stubEnv("MCP_AUTH_FETCH_ALLOWED_HOSTS", "api.example.com,*.trusted.dev");

    await expect(
      validateAuthenticatedFetchUrl("https://api.example.com./v1/ping"),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      validateAuthenticatedFetchUrl("https://sub.trusted.dev/health"),
    ).resolves.toMatchObject({ ok: true });

    const blocked = await validateAuthenticatedFetchUrl(
      "https://evil.example.net",
    );
    expect(blocked).toEqual({
      ok: false,
      error:
        'Host "evil.example.net" is not allowed. Add it to MCP_AUTH_FETCH_ALLOWED_HOSTS.',
    });

    // An allowlisted name must still resolve to a public address.
    lookupMock.mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    expect(
      (await validateAuthenticatedFetchUrl("https://api.example.com/")).ok,
    ).toBe(false);
  });

  // IPv4-translated addresses (::ffff:0:a.b.c.d, RFC 6145 / RFC 2765) are a
  // separate /96 from IPv4-mapped (::ffff:a.b.c.d), which BlockList already
  // normalizes to IPv4.
  describe("IPv4-translated range ::ffff:0:0:0/96", () => {
    const TRANSLATED = [
      "::ffff:0:a00:1",
      "::ffff:0:7f00:1",
      "::ffff:0:c0a8:101",
    ];

    it.each(TRANSLATED)("isBlockedAddress(%s) is true", (address) => {
      expect(isBlockedAddress(address)).toBe(true);
    });

    it("blocks the dotted-quad spelling too", () => {
      expect(isBlockedAddress("::ffff:0:10.0.0.1")).toBe(true);
    });

    it.each(TRANSLATED)("blocks the literal [%s] without DNS", async (ip) => {
      const result = await validateAuthenticatedFetchUrl(`http://[${ip}]/`);
      expect(result.ok).toBe(false);
      expect(lookupMock).not.toHaveBeenCalled();
    });

    it.each(TRANSLATED)("blocks a hostname resolving to %s", async (ip) => {
      lookupMock.mockResolvedValueOnce([{ address: ip, family: 6 }]);
      const result = await validateAuthenticatedFetchUrl(
        "https://xlat.example.com/",
      );
      expect(result.ok).toBe(false);
      expect(lookupMock).toHaveBeenCalledTimes(1);
    });

    it("leaves public IPv6 and public IPv4-mapped addresses allowed", async () => {
      expect(isBlockedAddress("2606:4700::1111")).toBe(false);
      expect(isBlockedAddress("::ffff:808:808")).toBe(false);
      expect(isBlockedAddress("::ffff:8.8.8.8")).toBe(false);
      // Private IPv4-mapped addresses stay blocked.
      expect(isBlockedAddress("::ffff:a00:1")).toBe(true);

      await expect(
        validateAuthenticatedFetchUrl("http://[::ffff:8.8.8.8]/"),
      ).resolves.toMatchObject({ ok: true });
      lookupMock.mockResolvedValueOnce([
        { address: "2606:4700::1111", family: 6 },
      ]);
      await expect(
        validateAuthenticatedFetchUrl("https://v6.example.com/"),
      ).resolves.toMatchObject({ ok: true });
    });

    it("allows them with the private-network override", async () => {
      vi.stubEnv("MCP_AUTH_FETCH_ALLOW_PRIVATE_NETWORKS", "true");
      for (const ip of TRANSLATED) {
        await expect(
          validateAuthenticatedFetchUrl(`http://[${ip}]/`),
        ).resolves.toMatchObject({ ok: true });
      }
      lookupMock.mockResolvedValueOnce([
        { address: "::ffff:0:a00:1", family: 6 },
      ]);
      await expect(
        validateAuthenticatedFetchUrl("https://xlat.example.com/"),
      ).resolves.toMatchObject({ ok: true });
    });
  });
});

describe("validated target pinning", () => {
  beforeEach(() => {
    lookupMock.mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns the addresses it checked", async () => {
    lookupMock.mockResolvedValueOnce(PUBLIC_IP);
    await expect(
      validateAuthenticatedFetchUrl("https://API.Example.com./v1"),
    ).resolves.toMatchObject({
      ok: true,
      host: "api.example.com",
      addresses: PUBLIC_IP,
    });
    expect(lookupMock).toHaveBeenCalledTimes(1);
  });

  it("pins nothing for IP literals or the private-network override", async () => {
    await expect(
      validateAuthenticatedFetchUrl("http://[2606:4700::1111]/"),
    ).resolves.toMatchObject({ ok: true, addresses: [] });
    vi.stubEnv("MCP_AUTH_FETCH_ALLOW_PRIVATE_NETWORKS", "true");
    await expect(
      validateAuthenticatedFetchUrl("https://example.com/"),
    ).resolves.toMatchObject({ ok: true, addresses: [] });
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it("answers lookups only with the validated addresses", () => {
    const lookup = createPinnedLookup("api.example.com", [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1::1", family: 6 },
    ]);
    const call = (host: string, options: LookupOptions) =>
      new Promise<unknown[]>((resolve) =>
        lookup(host, options, (...args: unknown[]) => resolve(args)),
      );

    return Promise.all([
      expect(call("api.example.com", { all: true })).resolves.toEqual([
        null,
        [
          { address: "93.184.216.34", family: 4 },
          { address: "2606:2800:220:1::1", family: 6 },
        ],
      ]),
      expect(call("API.example.com.", { family: 6 })).resolves.toEqual([
        null,
        "2606:2800:220:1::1",
        6,
      ]),
      call("other.example.com", {}).then(([err]) =>
        expect(err).toMatchObject({ code: "ENOTFOUND" }),
      ),
    ]);
  });

  it("fails closed when no validated address has the requested family", async () => {
    const lookup = createPinnedLookup("api.example.com", PUBLIC_IP);
    const [err] = await new Promise<unknown[]>((resolve) =>
      lookup("api.example.com", { family: 6 }, (...args: unknown[]) =>
        resolve(args),
      ),
    );
    expect(err).toMatchObject({ code: "ENOTFOUND" });
  });

  // The loopback servers below stand in for "the validated address": the URL
  // keeps a hostname whose real DNS answer is irrelevant, because the pinned
  // lookup never consults the resolver.
  describe("over loopback", () => {
    const servers: Array<Server | TlsServer> = [];

    /**
     * Start a server on an ephemeral loopback port.
     *
     * @param server - HTTP or TLS server.
     * @returns The bound port.
     */
    async function listen(server: Server | TlsServer): Promise<number> {
      servers.push(server);
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      return (server.address() as AddressInfo).port;
    }

    afterEach(async () => {
      await Promise.all(
        servers.splice(0).map(
          (s) =>
            new Promise<void>((resolve) => {
              s.close(() => resolve());
              if ("closeAllConnections" in s) s.closeAllConnections();
            }),
        ),
      );
    });

    it("connects to the validated address and keeps the Host header", async () => {
      let seenHost: string | undefined;
      const port = await listen(
        createServer((req, res) => {
          seenHost = req.headers.host;
          res.writeHead(302, { location: "/next", "x-test": "1" });
          res.end("moved");
        }),
      );

      const response = await fetchValidatedTarget(
        {
          url: new URL(`http://rebind.example.com:${port}/start`),
          host: "rebind.example.com",
          addresses: [{ address: "127.0.0.1", family: 4 }],
        },
        { method: "GET", headers: { "x-self-agent-signature": "0xsig" } },
      );

      expect(seenHost).toBe(`rebind.example.com:${port}`);
      // Redirects are returned to the caller, never followed here.
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/next");
      expect(await response.text()).toBe("moved");
    });

    it("sends the original hostname as TLS SNI", async () => {
      let seenServername: string | undefined;
      const server = createTlsServer({
        SNICallback(servername, callback) {
          seenServername = servername;
          callback(new Error("no certificate in tests"), undefined);
        },
      });
      server.on("tlsClientError", () => undefined);
      const port = await listen(server);

      await expect(
        fetchValidatedTarget(
          {
            url: new URL(`https://rebind.example.com:${port}/`),
            host: "rebind.example.com",
            addresses: [{ address: "127.0.0.1", family: 4 }],
          },
          { method: "GET", headers: {} },
        ),
      ).rejects.toBeInstanceOf(Error);
      expect(seenServername).toBe("rebind.example.com");
    });

    it("surfaces the abort reason when a timeout hits during the body", async () => {
      const port = await listen(
        createServer((_req, res) => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.write("partial");
          // Never ends: the caller's timeout must end the read.
        }),
      );

      const response = await fetchValidatedTarget(
        {
          url: new URL(`http://slow.example.com:${port}/`),
          host: "slow.example.com",
          addresses: [{ address: "127.0.0.1", family: 4 }],
        },
        { method: "GET", headers: {}, signal: AbortSignal.timeout(100) },
      );
      await expect(response.text()).rejects.toMatchObject({
        name: "TimeoutError",
      });
    });

    /**
     * Start a server that records each request's Content-Length,
     * Transfer-Encoding and raw body bytes.
     *
     * @returns The bound port and the recorded requests.
     */
    async function listenRecordingBodies(): Promise<{
      port: number;
      seen: Array<{
        method?: string;
        contentLength?: string;
        transferEncoding?: string;
        body: Buffer;
      }>;
    }> {
      const seen: Array<{
        method?: string;
        contentLength?: string;
        transferEncoding?: string;
        body: Buffer;
      }> = [];
      const port = await listen(
        createServer((req, res) => {
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            seen.push({
              method: req.method,
              contentLength: req.headers["content-length"],
              transferEncoding: req.headers["transfer-encoding"],
              body: Buffer.concat(chunks),
            });
            res.writeHead(204);
            res.end();
          });
        }),
      );
      return { port, seen };
    }

    // Non-ASCII so the UTF-8 byte length differs from string.length.
    const BODY = JSON.stringify({ note: "caf\u00e9 \u2713 \u{1f510}" });

    it.each(["DELETE", "POST", "PUT", "PATCH"])(
      "sends a %s body with a byte-accurate Content-Length",
      async (method) => {
        expect(Buffer.byteLength(BODY)).not.toBe(BODY.length);
        const { port, seen } = await listenRecordingBodies();
        const headers = { "content-type": "application/json" };

        const response = await fetchValidatedTarget(
          {
            url: new URL(`http://rebind.example.com:${port}/item`),
            host: "rebind.example.com",
            addresses: [{ address: "127.0.0.1", family: 4 }],
          },
          { method, headers, body: BODY },
        );

        expect(response.status).toBe(204);
        expect(seen).toHaveLength(1);
        expect(seen[0].method).toBe(method);
        expect(seen[0].transferEncoding).toBeUndefined();
        expect(seen[0].contentLength).toBe(String(Buffer.byteLength(BODY)));
        expect(seen[0].body.equals(Buffer.from(BODY, "utf8"))).toBe(true);
        // The caller's headers object is not modified.
        expect(headers).toEqual({ "content-type": "application/json" });
      },
    );

    it("replaces a caller-supplied Content-Length that disagrees with the body", async () => {
      const { port, seen } = await listenRecordingBodies();
      const headers = { "Content-Length": String(BODY.length) };

      await fetchValidatedTarget(
        {
          url: new URL(`http://rebind.example.com:${port}/item`),
          host: "rebind.example.com",
          addresses: [{ address: "127.0.0.1", family: 4 }],
        },
        { method: "DELETE", headers, body: BODY },
      );

      expect(seen[0].contentLength).toBe(String(Buffer.byteLength(BODY)));
      expect(seen[0].body.toString("utf8")).toBe(BODY);
      expect(headers).toEqual({ "Content-Length": String(BODY.length) });
    });

    it("sends Content-Length: 0 for an empty body", async () => {
      const { port, seen } = await listenRecordingBodies();

      await fetchValidatedTarget(
        {
          url: new URL(`http://rebind.example.com:${port}/item`),
          host: "rebind.example.com",
          addresses: [{ address: "127.0.0.1", family: 4 }],
        },
        { method: "DELETE", headers: {}, body: "" },
      );

      expect(seen[0].contentLength).toBe("0");
      expect(seen[0].body).toHaveLength(0);
    });

    it("rejects a body on GET like fetch does", async () => {
      await expect(
        fetchValidatedTarget(
          {
            url: new URL("http://rebind.example.com/"),
            host: "rebind.example.com",
            addresses: [{ address: "127.0.0.1", family: 4 }],
          },
          { method: "GET", headers: {}, body: "x" },
        ),
      ).rejects.toBeInstanceOf(TypeError);
    });
  });
});
