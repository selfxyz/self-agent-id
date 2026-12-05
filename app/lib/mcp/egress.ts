// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/**
 * Egress policy for the self_authenticated_fetch MCP tool.
 *
 * The tool sends requests signed with the server's agent key, so it must
 * never reach internal services. MCP_AUTH_FETCH_ALLOWED_HOSTS restricts hosts
 * (supports "*.example.com"); MCP_AUTH_FETCH_ALLOW_PRIVATE_NETWORKS=true
 * disables the private-network check.
 *
 * The check resolves DNS once per hop, and {@link fetchValidatedTarget}
 * connects only to the addresses that check approved, keeping the hostname for
 * TLS SNI, certificate verification and the Host header.
 */

import { Buffer } from "node:buffer";
import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup } from "node:dns/promises";
import {
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";

const HTTP_PROTOCOLS = new Set(["http:", "https:"]);

// Private, loopback, link-local, shared, reserved, documentation, benchmark and
// multicast ranges. BlockList also matches IPv4-mapped IPv6 (::ffff:a.b.c.d)
// against the IPv4 rules.
const BLOCKED_RANGES: Array<[string, number, "ipv4" | "ipv6"]> = [
  ["0.0.0.0", 8, "ipv4"],
  ["10.0.0.0", 8, "ipv4"],
  ["100.64.0.0", 10, "ipv4"],
  ["127.0.0.0", 8, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["172.16.0.0", 12, "ipv4"],
  ["192.0.0.0", 24, "ipv4"],
  ["192.0.2.0", 24, "ipv4"],
  ["192.88.99.0", 24, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["198.18.0.0", 15, "ipv4"],
  ["198.51.100.0", 24, "ipv4"],
  ["203.0.113.0", 24, "ipv4"],
  ["224.0.0.0", 4, "ipv4"],
  ["240.0.0.0", 4, "ipv4"], // includes 255.255.255.255
  ["::", 96, "ipv6"], // unspecified, loopback, IPv4-compatible
  ["::ffff:0:0:0", 96, "ipv6"], // IPv4-translated (RFC 6145, RFC 2765)
  ["64:ff9b::", 96, "ipv6"], // NAT64
  ["64:ff9b:1::", 48, "ipv6"], // local-use NAT64
  ["100::", 64, "ipv6"], // discard-only
  ["2001::", 32, "ipv6"], // Teredo
  ["2001:db8::", 32, "ipv6"], // documentation
  ["2002::", 16, "ipv6"], // 6to4
  ["fc00::", 7, "ipv6"], // unique-local
  ["fe80::", 10, "ipv6"], // link-local
  ["fec0::", 10, "ipv6"], // site-local
  ["ff00::", 8, "ipv6"], // multicast
];

const blockedAddresses = new BlockList();
for (const [net, prefix, type] of BLOCKED_RANGES) {
  blockedAddresses.addSubnet(net, prefix, type);
}

/**
 * Check whether an IP is in a blocked (non-public) range.
 *
 * @param address - IPv4 or IPv6 literal.
 * @returns True if blocked, or if the input is not an IP at all.
 */
export function isBlockedAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 0) return true;
  return blockedAddresses.check(address, version === 4 ? "ipv4" : "ipv6");
}

/**
 * Parse the comma-separated host allowlist (lowercased, trailing dot dropped).
 *
 * @param raw - MCP_AUTH_FETCH_ALLOWED_HOSTS value.
 * @returns Host patterns.
 */
function parseHostAllowlist(raw: string): string[] {
  return raw
    .split(",")
    .map((value) => value.trim().toLowerCase().replace(/\.$/, ""))
    .filter(Boolean);
}

/**
 * Match a host against one allowlist pattern.
 *
 * @param host - Normalised hostname.
 * @param pattern - Exact host, or "*.suffix" (matches subdomains only, not
 *   the bare suffix).
 * @returns True on a match.
 */
function hostMatchesPattern(host: string, pattern: string): boolean {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(2);
    return host.endsWith(`.${suffix}`);
  }
  return host === pattern;
}

/**
 * Read a boolean environment flag.
 *
 * @param name - Variable name.
 * @param fallback - Value when unset or empty.
 * @returns True for "1", "true" or "yes" (case-insensitive), else false.
 */
function envFlag(name: string, fallback: boolean): boolean {
  const value = (process.env[name] || "").trim().toLowerCase();
  if (!value) return fallback;
  return value === "1" || value === "true" || value === "yes";
}

/**
 * A URL that passed the egress policy, with the addresses it was checked
 * against. Pass it to {@link fetchValidatedTarget} so the connection goes to
 * one of those addresses rather than to a fresh DNS answer.
 */
export interface ValidatedTarget {
  /** The parsed URL (hostname unchanged, used for TLS SNI and Host). */
  url: URL;
  /** Normalised hostname: lowercase, no IPv6 brackets or trailing dot. */
  host: string;
  /**
   * Addresses that passed the private-range check. Empty when the host is an
   * IP literal or MCP_AUTH_FETCH_ALLOW_PRIVATE_NETWORKS is set (nothing to
   * pin; the system resolver is used).
   */
  addresses: LookupAddress[];
}

/** Outcome of an egress check: the validated target, or why it was refused. */
export type EgressResult =
  ({ ok: true } & ValidatedTarget) | { ok: false; error: string };

/**
 * Validate one hop of an authenticated fetch.
 *
 * Callers must re-run this for every redirect target. Checks, in order: URL
 * parses, http(s) only, host allowlist (when set), then (unless private
 * networks are allowed) IP literals, single-label / .localhost / .internal
 * names, and every DNS answer against the blocked ranges.
 *
 * @param rawUrl - URL requested by the MCP client or a redirect.
 * @returns `{ ok: true, url, host, addresses }`, or `{ ok: false, error }`
 *   with the reason.
 */
export async function validateAuthenticatedFetchUrl(
  rawUrl: string,
): Promise<EgressResult> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "Invalid URL" };
  }

  if (!HTTP_PROTOCOLS.has(parsed.protocol)) {
    return { ok: false, error: "Only http:// and https:// URLs are allowed" };
  }

  // URL.hostname keeps IPv6 brackets and a trailing root dot.
  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");

  const allowlist = parseHostAllowlist(
    process.env.MCP_AUTH_FETCH_ALLOWED_HOSTS || "",
  );
  if (
    allowlist.length > 0 &&
    !allowlist.some((pattern) => hostMatchesPattern(host, pattern))
  ) {
    return {
      ok: false,
      error:
        `Host "${host}" is not allowed. ` +
        "Add it to MCP_AUTH_FETCH_ALLOWED_HOSTS.",
    };
  }

  const allowed: EgressResult = { ok: true, url: parsed, host, addresses: [] };
  if (envFlag("MCP_AUTH_FETCH_ALLOW_PRIVATE_NETWORKS", false)) return allowed;

  const blocked: EgressResult = {
    ok: false,
    error:
      `Host "${host}" resolves to a private/local network target. ` +
      "Set MCP_AUTH_FETCH_ALLOW_PRIVATE_NETWORKS=true to override.",
  };

  if (isIP(host)) return isBlockedAddress(host) ? blocked : allowed;

  // Single-label names (intranet hosts, "localhost", "metadata") and the
  // reserved .localhost / .internal suffixes never point at public services.
  if (
    !host.includes(".") ||
    host.endsWith(".localhost") ||
    host.endsWith(".internal")
  ) {
    return blocked;
  }

  let addresses: LookupAddress[];
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    return { ok: false, error: `Host "${host}" could not be resolved` };
  }
  if (
    addresses.length === 0 ||
    addresses.some((a) => isBlockedAddress(a.address))
  ) {
    return blocked;
  }

  // The caller connects to these exact addresses (see fetchValidatedTarget),
  // so a later DNS answer cannot change where the request goes.
  return { ...allowed, addresses };
}

/**
 * Build a `net` lookup function that answers only with pre-validated
 * addresses, so the socket connects to an address the egress policy checked.
 * It fails closed for any other hostname or when no address matches the
 * requested family.
 *
 * @param host - Normalised hostname the addresses belong to.
 * @param addresses - Addresses that passed the egress policy.
 * @returns A lookup function for `http.request` / `net.connect`.
 */
export function createPinnedLookup(
  host: string,
  addresses: readonly LookupAddress[],
): LookupFunction {
  return (
    hostname: string,
    options: LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ) => {
    const name = hostname.toLowerCase().replace(/\.$/, "");
    const family =
      options.family === "IPv4"
        ? 4
        : options.family === "IPv6"
          ? 6
          : options.family;
    const matches =
      name === host
        ? addresses.filter((a) => !family || a.family === family)
        : [];
    if (matches.length === 0) {
      const err: NodeJS.ErrnoException = new Error(
        `No validated address for ${hostname}`,
      );
      err.code = "ENOTFOUND";
      callback(err, []);
      return;
    }
    if (options.all) {
      callback(
        null,
        matches.map((a) => ({ address: a.address, family: a.family })),
      );
    } else {
      callback(null, matches[0].address, matches[0].family);
    }
  };
}

/** Request options for {@link fetchValidatedTarget}. */
export interface ValidatedRequestInit {
  /** HTTP method. */
  method: string;
  /** Request headers (Host is derived from the URL). */
  headers: Record<string, string>;
  /** Request body, if any. */
  body?: string;
  /** Aborts the request and the response body. */
  signal?: AbortSignal;
}

// Statuses whose Response must not carry a body.
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * Wrap a Node response in a WHATWG Response.
 *
 * @param res - Incoming response.
 * @returns A Response streaming the body.
 * @throws RangeError for a status outside 200-599.
 */
function toWebResponse(res: IncomingMessage): Response {
  const headers = new Headers();
  for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
    headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
  }
  const status = res.statusCode ?? 0;
  const init = { status, statusText: res.statusMessage, headers };
  if (NULL_BODY_STATUSES.has(status)) {
    res.resume();
    return new Response(null, init);
  }
  return new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, init);
}

/**
 * Read an aborted signal's reason as an Error.
 *
 * @param signal - An aborted signal.
 * @returns The reason (e.g. a TimeoutError DOMException), or a generic
 *   AbortError when the reason is not an Error.
 */
function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

/**
 * Copy request headers and add explicit body framing.
 *
 * `http.request` sends neither Content-Length nor chunked encoding for some
 * methods (e.g. DELETE), so the server would read an empty body and any
 * signature over the body would fail to verify. When a body is present, any
 * caller-supplied Content-Length or Transfer-Encoding is dropped and replaced
 * by a Content-Length equal to the body's UTF-8 byte length, so the framing
 * always matches the bytes sent. The caller's object is not modified.
 *
 * @param headers - Caller-supplied request headers.
 * @param body - Request body, if any.
 * @returns A new headers object.
 */
function withBodyFraming(
  headers: Record<string, string>,
  body: string | undefined,
): OutgoingHttpHeaders {
  if (body === undefined) return { ...headers };
  const framed: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === "content-length" || lower === "transfer-encoding") continue;
    framed[name] = value;
  }
  framed["content-length"] = String(Buffer.byteLength(body, "utf8"));
  return framed;
}

/**
 * Send one HTTP request to a target returned by
 * {@link validateAuthenticatedFetchUrl}.
 *
 * The socket connects only to `target.addresses` (when non-empty), while the
 * URL's hostname is kept for the Host header, TLS SNI and certificate
 * verification. Redirects are never followed: 3xx responses are returned so
 * the caller can validate the next hop. A fresh connection is used for every
 * call (no pooled sockets). The response body is not decompressed (no
 * Accept-Encoding is sent). A body is always sent with a Content-Length equal
 * to its UTF-8 byte length (see {@link withBodyFraming}).
 *
 * @param target - A validated target.
 * @param init - Method, headers, body and abort signal.
 * @returns The response.
 * @throws TypeError for a GET/HEAD request with a body (as `fetch` does); the
 *   signal's reason when aborted; otherwise the underlying network error.
 */
export function fetchValidatedTarget(
  target: ValidatedTarget,
  init: ValidatedRequestInit,
): Promise<Response> {
  const method = init.method.toUpperCase();
  if (init.body !== undefined && (method === "GET" || method === "HEAD")) {
    return Promise.reject(
      new TypeError("Request with GET/HEAD method cannot have body"),
    );
  }
  const send = target.url.protocol === "https:" ? httpsRequest : httpRequest;
  const { signal } = init;
  if (signal?.aborted) return Promise.reject(abortReason(signal));

  return new Promise<Response>((resolve, reject) => {
    let response: IncomingMessage | undefined;
    const req = send(
      target.url,
      {
        method,
        headers: withBodyFraming(init.headers, init.body),
        agent: false,
        lookup:
          target.addresses.length > 0
            ? createPinnedLookup(target.host, target.addresses)
            : undefined,
      },
      (res) => {
        response = res;
        res.once("close", stopListening);
        try {
          resolve(toWebResponse(res));
        } catch (err) {
          res.destroy();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      },
    );
    // Abort with the signal's reason (e.g. TimeoutError), before or after the
    // response headers arrive, so callers see the same error as with fetch.
    const onAbort = () => {
      if (!signal) return;
      const reason = abortReason(signal);
      response?.destroy(reason);
      req.destroy(reason);
    };
    function stopListening() {
      signal?.removeEventListener("abort", onAbort);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    req.once("close", () => {
      if (!response) stopListening();
    });
    req.on("error", reject);
    req.end(init.body);
  });
}
