// SPDX-FileCopyrightText: 2025-2026 Social Connect Labs, Inc.
// SPDX-License-Identifier: BUSL-1.1
// NOTE: Converts to Apache-2.0 on 2029-06-11 per LICENSE.

/** Tests for the `self-agent` CLI; live on-chain cases run only with SELF_AGENT_LIVE_TEST=1. */

import { after, before, describe, it } from "node:test";
import assert from "node:assert";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { ethers } from "ethers";

const CLI_PATH = resolve(__dirname, "..", "cli.js");
const REPO_ROOT = resolve(__dirname, "..", "..", "..");
const HARNESS_SCRIPT = resolve(
  REPO_ROOT,
  "scripts",
  "local-registry-harness.sh",
);
const HUMAN_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const LIVE = process.env.SELF_AGENT_LIVE_TEST === "1";

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface LocalHarness {
  rpcUrl: string;
  chainId: number;
  registryAddress: string;
  anvilPid: number;
  deployerPrivateKey: string;
  deployerAddress: string;
}

let harness: LocalHarness | null = null;

/** Run the built CLI synchronously and capture its output. */
function runCli(args: string[]): CliResult {
  const out = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
  });
  return {
    status: out.status,
    stdout: out.stdout || "",
    stderr: out.stderr || "",
  };
}

/** Run the built CLI without blocking the event loop (so in-process servers can answer). */
function runCliAsync(args: string[]): Promise<CliResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args]);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", rejectRun);
    child.on("close", (status) => resolveRun({ status, stdout, stderr }));
  });
}

/** Return a session file path inside a fresh temp directory. */
function createTempSessionPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "self-agent-cli-"));
  return join(dir, "session.json");
}

/** Run scripts/local-registry-harness.sh (anvil + mock registry). */
function runHarness(args: string[]): CliResult {
  const out = spawnSync(HARNESS_SCRIPT, args, { encoding: "utf8" });
  return {
    status: out.status,
    stdout: out.stdout || "",
    stderr: out.stderr || "",
  };
}

/** Read and parse a JSON file. */
function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** Return the running harness, failing the test if it was not started. */
function requireHarness(): LocalHarness {
  assert.ok(harness, "local harness is required for live tests");
  return harness;
}

/** Set an agent's ID and verified flag on the harness registry. */
function setHarnessAgent(
  agentAddress: string,
  agentId: number,
  verified = true,
): void {
  const local = requireHarness();
  const key = ethers.zeroPadValue(ethers.getAddress(agentAddress), 32);
  const set = runHarness([
    "set-agent",
    "--rpc-url",
    local.rpcUrl,
    "--registry",
    local.registryAddress,
    "--agent-key",
    key,
    "--agent-id",
    String(agentId),
    "--verified",
    verified ? "true" : "false",
    "--private-key",
    local.deployerPrivateKey,
  ]);
  assert.strictEqual(set.status, 0, set.stderr || set.stdout);
}

/** Ask the OS for a free localhost TCP port. */
async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createNetServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        rejectPort(new Error("Unable to allocate test server port"));
        return;
      }
      const port = address.port;
      server.close(() => resolvePort(port));
    });
  });
}

/** How the fake registry answers `isProofFresh`. */
type FreshnessAnswer = "fresh" | "expired" | "error";

/** State of the fake registry served by {@link startRegistryRpc}. */
interface FakeRegistry {
  /** `getAgentId` for any key (0 = no agent). */
  agentId: number;
  /** `hasHumanProof(agentId)`; default true. */
  hasHumanProof?: boolean;
  /** `isProofFresh(agentId)`; default "fresh". */
  freshness?: FreshnessAnswer;
  /**
   * `isVerifiedAgent(key)`; default false. The CLI must not consult it (it is
   * freshness-gated on-chain), so tests set it against the expected outcome.
   */
  isVerifiedAgent?: boolean;
  /**
   * Leave every request after the first `isProofFresh` answer unanswered, so
   * later polls only end when the wait deadline cuts them short.
   */
  stallAfterFreshnessRead?: boolean;
}

/** Function selector for a Solidity signature. */
const selector = (sig: string) => ethers.id(sig).slice(0, 10);
const IS_VERIFIED_AGENT = selector("isVerifiedAgent(bytes32)");
const GET_AGENT_ID = selector("getAgentId(bytes32)");
const HAS_HUMAN_PROOF = selector("hasHumanProof(uint256)");
const IS_PROOF_FRESH = selector("isProofFresh(uint256)");

/**
 * Start a local JSON-RPC server for chain 31337 whose registry answers
 * `getAgentId`, `hasHumanProof`, `isProofFresh` and `isVerifiedAgent` per
 * `registry`. `selectorsCalled` records every registry selector that was
 * read, so tests can check which reads the CLI made.
 */
async function startRegistryRpc(registry: FakeRegistry): Promise<{
  url: string;
  selectorsCalled: Set<string>;
  close: () => void;
}> {
  const {
    agentId,
    hasHumanProof = true,
    freshness = "fresh",
    isVerifiedAgent = false,
    stallAfterFreshnessRead = false,
  } = registry;
  const word = (n: number | bigint) => ethers.toBeHex(n, 32);
  const selectorsCalled = new Set<string>();

  interface RpcCall {
    id: number;
    method: string;
    params?: Array<{ data?: string; input?: string }>;
  }
  const selectorOf = (call: RpcCall) =>
    (call.params?.[0]?.data ?? call.params?.[0]?.input ?? "").slice(0, 10);
  const answer = (call: RpcCall) => {
    if (call.method === "eth_chainId") {
      return { jsonrpc: "2.0", id: call.id, result: "0x7a69" };
    }
    const sel = selectorOf(call);
    if (sel) selectorsCalled.add(sel);
    if (sel === IS_PROOF_FRESH && freshness === "error") {
      return {
        jsonrpc: "2.0",
        id: call.id,
        error: { code: -32000, message: "upstream unavailable" },
      };
    }
    let result = word(0);
    if (sel === IS_VERIFIED_AGENT) result = word(isVerifiedAgent ? 1 : 0);
    else if (sel === GET_AGENT_ID) result = word(agentId);
    else if (sel === HAS_HUMAN_PROOF) result = word(hasHumanProof ? 1 : 0);
    else if (sel === IS_PROOF_FRESH) {
      result = word(freshness === "fresh" ? 1 : 0);
    }
    return { jsonrpc: "2.0", id: call.id, result };
  };

  let freshnessAnswered = false;
  const rpc = createHttpServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (stallAfterFreshnessRead && freshnessAnswered) return;
      const body = JSON.parse(raw) as RpcCall | RpcCall[];
      const calls = Array.isArray(body) ? body : [body];
      if (calls.some((c) => selectorOf(c) === IS_PROOF_FRESH)) {
        freshnessAnswered = true;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)),
      );
    });
  });
  await new Promise<void>((r) => rpc.listen(0, "127.0.0.1", r));
  const port = (rpc.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    selectorsCalled,
    close: () => {
      rpc.closeAllConnections();
      rpc.close();
    },
  };
}

/** Create a linked registration session on chain 31337 against `rpcUrl`. */
function initLocalRegisterSession(rpcUrl: string): string {
  const sessionPath = createTempSessionPath();
  const init = runCli([
    "register",
    "init",
    "--mode",
    "linked",
    "--human-address",
    HUMAN_ADDRESS,
    "--chain",
    "31337",
    "--registry",
    "0x0000000000000000000000000000000000000001",
    "--rpc",
    rpcUrl,
    "--out",
    sessionPath,
  ]);
  assert.strictEqual(init.status, 0, init.stderr);
  return sessionPath;
}

/** Create a linked deregistration session on chain 31337 against `rpcUrl`. */
function initLocalDeregisterSession(rpcUrl: string): string {
  const sessionPath = createTempSessionPath();
  const init = runCli([
    "deregister",
    "init",
    "--mode",
    "linked",
    "--human-address",
    HUMAN_ADDRESS,
    "--agent-address",
    "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
    "--chain",
    "31337",
    "--registry",
    "0x0000000000000000000000000000000000000001",
    "--rpc",
    rpcUrl,
    "--out",
    sessionPath,
  ]);
  assert.strictEqual(init.status, 0, init.stderr);
  return sessionPath;
}

/** Run `deregister wait` for a bounded time. */
function runShortDeregisterWait(
  sessionPath: string,
  timeoutSeconds: number,
): Promise<CliResult> {
  return runCliAsync([
    "deregister",
    "wait",
    "--session",
    sessionPath,
    "--timeout-seconds",
    String(timeoutSeconds),
    "--poll-ms",
    "200",
  ]);
}

/** Run `register wait` for a bounded time (default 1s). */
function runShortRegisterWait(
  sessionPath: string,
  timeoutSeconds = 1,
): Promise<CliResult> {
  return runCliAsync([
    "register",
    "wait",
    "--session",
    sessionPath,
    "--timeout-seconds",
    String(timeoutSeconds),
    "--poll-ms",
    "200",
  ]);
}

describe("CLI registration", () => {
  before(async () => {
    if (!LIVE) return;
    const harnessPort = await getFreePort();
    const start = runHarness(["start", "--port", String(harnessPort)]);
    assert.strictEqual(start.status, 0, start.stderr || start.stdout);
    harness = JSON.parse(start.stdout) as LocalHarness;
  });

  after(() => {
    if (!harness) return;
    const stop = runHarness(["stop", "--pid", String(harness.anvilPid)]);
    assert.strictEqual(stop.status, 0, stop.stderr || stop.stdout);
    harness = null;
  });

  it("creates linked session and exports key only with unsafe flag", () => {
    const sessionPath = createTempSessionPath();
    const init = runCli([
      "register",
      "init",
      "--mode",
      "linked",
      "--human-address",
      "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
      "--network",
      "testnet",
      "--out",
      sessionPath,
    ]);
    assert.strictEqual(init.status, 0, init.stderr);

    const blocked = runCli(["register", "export", "--session", sessionPath]);
    assert.notStrictEqual(
      blocked.status,
      0,
      "export without --unsafe must fail",
    );

    const keyPath = join(resolve(sessionPath, ".."), "agent.key");
    const ok = runCli([
      "register",
      "export",
      "--session",
      sessionPath,
      "--unsafe",
      "--out-key",
      keyPath,
    ]);
    assert.strictEqual(ok.status, 0, ok.stderr);
    assert.ok(existsSync(keyPath), "agent key file should be written");
    // Not registered on-chain yet: export still works but says so.
    assert.match(ok.stderr, /not registered on-chain yet/);
    assert.strictEqual(JSON.parse(ok.stdout).registered, false);
  });

  for (const mode of ["smartwallet", "privy", "ed25519", "ed25519-linked"]) {
    it(`rejects ${mode} mode with a pointer to the SDK`, () => {
      const init = runCli([
        "register",
        "init",
        "--mode",
        mode,
        "--human-address",
        HUMAN_ADDRESS,
        "--out",
        createTempSessionPath(),
      ]);
      assert.notStrictEqual(init.status, 0);
      assert.match(init.stderr, /not supported by the CLI/);
    });
  }

  it("rejects self-custody (not a registration mode)", () => {
    const init = runCli([
      "register",
      "init",
      "--mode",
      "self-custody",
      "--human-address",
      HUMAN_ADDRESS,
      "--out",
      createTempSessionPath(),
    ]);
    assert.notStrictEqual(init.status, 0);
    assert.match(init.stderr, /Unsupported mode/);
  });

  it("builds wallet-free session with W userData", () => {
    const sessionPath = createTempSessionPath();
    const init = runCli([
      "register",
      "init",
      "--mode",
      "wallet-free",
      "--network",
      "testnet",
      "--out",
      sessionPath,
    ]);
    assert.strictEqual(init.status, 0, init.stderr);

    const session = readJson<{
      registration: {
        agentAddress: string;
        humanIdentifier: string;
        userDefinedData?: string;
      };
      secrets?: { agentPrivateKey?: string };
    }>(sessionPath);
    assert.strictEqual(
      session.registration.humanIdentifier,
      session.registration.agentAddress,
    );
    assert.match(session.registration.userDefinedData || "", /^W[0-5]/);
    assert.ok(session.secrets?.agentPrivateKey);
  });

  it("builds linked deregistration session", () => {
    const sessionPath = createTempSessionPath();
    const init = runCli([
      "deregister",
      "init",
      "--mode",
      "linked",
      "--human-address",
      "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
      "--agent-address",
      "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
      "--network",
      "testnet",
      "--out",
      sessionPath,
    ]);
    assert.strictEqual(init.status, 0, init.stderr);

    const session = readJson<{
      operation: string;
      mode: string;
      registration: { userDefinedData?: string };
      secrets?: { agentPrivateKey?: string };
    }>(sessionPath);
    assert.strictEqual(session.operation, "deregister");
    assert.strictEqual(session.mode, "linked");
    assert.match(
      session.registration.userDefinedData || "",
      /^X[0-5][0-9a-f]{40}$/i,
    );
    assert.strictEqual(session.secrets, undefined);
  });

  it("prints /cli/register QR URL with exactly the fields the server reads", () => {
    const sessionPath = createTempSessionPath();
    const init = runCli([
      "register",
      "init",
      "--mode",
      "linked",
      "--human-address",
      HUMAN_ADDRESS,
      "--network",
      "testnet",
      "--minimum-age",
      "18",
      "--out",
      sessionPath,
    ]);
    assert.strictEqual(init.status, 0, init.stderr);

    const open = runCli(["register", "open", "--session", sessionPath]);
    assert.strictEqual(open.status, 0, open.stderr);
    const { url } = JSON.parse(open.stdout) as { url: string };
    const parsed = new URL(url);
    assert.strictEqual(parsed.origin, "https://agent-api.self.xyz");
    assert.strictEqual(parsed.pathname, "/cli/register");
    const payload = JSON.parse(
      Buffer.from(
        parsed.searchParams.get("payload") || "",
        "base64url",
      ).toString("utf8"),
    ) as Record<string, unknown>;
    assert.deepStrictEqual(Object.keys(payload).sort(), [
      "appName",
      "chainId",
      "disclosures",
      "endpointType",
      "expiresAt",
      "humanIdentifier",
      "mode",
      "operation",
      "registryAddress",
      "scope",
      "userDefinedData",
      "version",
    ]);
    assert.strictEqual(payload.appName, "Self Agent ID");
    assert.strictEqual(payload.scope, "self-agent-id");
    assert.strictEqual(payload.endpointType, "staging_celo");
    assert.strictEqual(payload.chainId, 11142220);
    assert.strictEqual(
      payload.registryAddress,
      "0x043DaCac8b0771DD5b444bCC88f2f8BBDBEdd379",
    );
    assert.strictEqual(payload.humanIdentifier, HUMAN_ADDRESS);
    assert.match(String(payload.userDefinedData), /^K1/);
    assert.strictEqual(
      (payload.disclosures as { minimumAge: number }).minimumAge,
      18,
    );
  });

  it("wait reports a timeout distinctly and does not mark the session expired", async () => {
    // Fake chain 31337 node: every eth_call returns zero (not verified, agentId 0).
    const rpc = createHttpServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const answer = (call: { id: number; method: string }) => ({
          jsonrpc: "2.0",
          id: call.id,
          result:
            call.method === "eth_chainId" ? "0x7a69" : "0x" + "0".repeat(64),
        });
        const body = JSON.parse(raw);
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)),
        );
      });
    });
    await new Promise<void>((r) => rpc.listen(0, "127.0.0.1", r));
    const port = (rpc.address() as AddressInfo).port;
    try {
      const sessionPath = createTempSessionPath();
      const init = runCli([
        "register",
        "init",
        "--mode",
        "linked",
        "--human-address",
        HUMAN_ADDRESS,
        "--chain",
        "31337",
        "--registry",
        "0x0000000000000000000000000000000000000001",
        "--rpc",
        `http://127.0.0.1:${port}`,
        "--out",
        sessionPath,
      ]);
      assert.strictEqual(init.status, 0, init.stderr);

      const wait = await runCliAsync([
        "register",
        "wait",
        "--session",
        sessionPath,
        "--timeout-seconds",
        "1",
        "--poll-ms",
        "200",
      ]);
      assert.strictEqual(wait.status, 2, wait.stderr);
      assert.match(wait.stderr, /Timed out after 1s/);
      assert.match(wait.stderr, /still valid/);

      const session = readJson<{
        state: { stage: string; lastError?: string };
      }>(sessionPath);
      assert.strictEqual(session.state.stage, "initialized");
      assert.match(session.state.lastError || "", /Timed out/);
    } finally {
      rpc.close();
    }
  });

  it("register wait reports an agent with a fresh human proof as verified", async () => {
    // isVerifiedAgent is false here: registration is read from
    // getAgentId + hasHumanProof, freshness from isProofFresh.
    const rpc = await startRegistryRpc({ agentId: 7, freshness: "fresh" });
    try {
      const sessionPath = initLocalRegisterSession(rpc.url);
      // Generous timeout: this exits as soon as verification succeeds, so a
      // long bound only guards against slow child startup / RPC under load.
      const wait = await runShortRegisterWait(sessionPath, 15);
      assert.strictEqual(wait.status, 0, wait.stderr);
      const out = JSON.parse(wait.stdout) as {
        ok: boolean;
        stage: string;
        agentId: string;
      };
      assert.strictEqual(out.ok, true);
      assert.strictEqual(out.stage, "onchain_verified");
      assert.strictEqual(out.agentId, "7");
      const session = readJson<{ state: { stage: string; agentId?: string } }>(
        sessionPath,
      );
      assert.strictEqual(session.state.stage, "onchain_verified");
      assert.strictEqual(session.state.agentId, "7");
      assert.ok(rpc.selectorsCalled.has(HAS_HUMAN_PROOF));
      assert.ok(!rpc.selectorsCalled.has(IS_VERIFIED_AGENT));
    } finally {
      rpc.close();
    }
  });

  it("register wait reports an expired proof even though isVerifiedAgent is false", async () => {
    // A freshness-gated isVerifiedAgent is false once the proof expired; the
    // agent is still registered (hasHumanProof), so the reason is "expired".
    const rpc = await startRegistryRpc({
      agentId: 7,
      hasHumanProof: true,
      freshness: "expired",
      isVerifiedAgent: false,
    });
    try {
      const sessionPath = initLocalRegisterSession(rpc.url);
      const wait = await runShortRegisterWait(sessionPath);
      assert.strictEqual(wait.status, 2, wait.stdout);
      assert.doesNotMatch(wait.stdout, /onchain_verified/);
      assert.match(wait.stderr, /human proof has expired/);
      const session = readJson<{
        state: { stage: string; agentId?: string; lastError?: string };
      }>(sessionPath);
      assert.strictEqual(session.state.stage, "initialized");
      assert.strictEqual(session.state.agentId, undefined);
      assert.match(session.state.lastError || "", /human proof has expired/);
      assert.ok(!rpc.selectorsCalled.has(IS_VERIFIED_AGENT));
    } finally {
      rpc.close();
    }
  });

  it("register wait keeps polling while the agent has no human proof", async () => {
    // isVerifiedAgent true and a fresh proof must not count without hasHumanProof.
    const rpc = await startRegistryRpc({
      agentId: 7,
      hasHumanProof: false,
      freshness: "fresh",
      isVerifiedAgent: true,
    });
    try {
      const sessionPath = initLocalRegisterSession(rpc.url);
      const wait = await runShortRegisterWait(sessionPath);
      assert.strictEqual(wait.status, 2, wait.stdout);
      assert.doesNotMatch(wait.stdout, /onchain_verified/);
      assert.match(wait.stderr, /Timed out after 1s/);
      assert.doesNotMatch(wait.stderr, /human proof has expired/);
      const session = readJson<{
        state: { stage: string; agentId?: string };
      }>(sessionPath);
      assert.strictEqual(session.state.stage, "initialized");
      assert.strictEqual(session.state.agentId, undefined);
      assert.ok(!rpc.selectorsCalled.has(IS_PROOF_FRESH));
    } finally {
      rpc.close();
    }
  });

  it("register wait keeps the expired-proof reason when a later poll is cut short", async () => {
    const rpc = await startRegistryRpc({
      agentId: 7,
      freshness: "expired",
      stallAfterFreshnessRead: true,
    });
    try {
      const sessionPath = initLocalRegisterSession(rpc.url);
      const wait = await runShortRegisterWait(sessionPath);
      assert.strictEqual(wait.status, 2, wait.stdout);
      assert.match(wait.stderr, /human proof has expired/);
      assert.doesNotMatch(wait.stderr, /did not complete before the timeout/);
      const session = readJson<{ state: { lastError?: string } }>(sessionPath);
      assert.match(session.state.lastError || "", /human proof has expired/);
    } finally {
      rpc.close();
    }
  });

  it("register wait fails closed when proof freshness cannot be read", async () => {
    const rpc = await startRegistryRpc({ agentId: 7, freshness: "error" });
    try {
      const sessionPath = initLocalRegisterSession(rpc.url);
      const wait = await runShortRegisterWait(sessionPath);
      assert.strictEqual(wait.status, 2, wait.stdout);
      assert.doesNotMatch(wait.stdout, /onchain_verified/);
      assert.match(wait.stderr, /proof freshness could not be read/);
      const session = readJson<{ state: { stage: string } }>(sessionPath);
      assert.strictEqual(session.state.stage, "initialized");
    } finally {
      rpc.close();
    }
  });

  it("deregister wait does not complete while the agent id is non-zero", async () => {
    // Expired proof and isVerifiedAgent false: still registered, not deregistered.
    const rpc = await startRegistryRpc({
      agentId: 7,
      hasHumanProof: true,
      freshness: "expired",
      isVerifiedAgent: false,
    });
    try {
      const sessionPath = initLocalDeregisterSession(rpc.url);
      const wait = await runShortDeregisterWait(sessionPath, 1);
      assert.strictEqual(wait.status, 2, wait.stdout);
      assert.doesNotMatch(wait.stdout, /onchain_deregistered/);
      const session = readJson<{ state: { stage: string } }>(sessionPath);
      assert.notStrictEqual(session.state.stage, "onchain_deregistered");
    } finally {
      rpc.close();
    }
  });

  it("deregister wait completes once the agent id is zero", async () => {
    const rpc = await startRegistryRpc({ agentId: 0, isVerifiedAgent: true });
    try {
      const sessionPath = initLocalDeregisterSession(rpc.url);
      const wait = await runShortDeregisterWait(sessionPath, 15);
      assert.strictEqual(wait.status, 0, wait.stderr);
      assert.match(wait.stdout, /"stage":\s*"onchain_deregistered"/);
      // hasHumanProof is skipped for agent id 0.
      assert.ok(!rpc.selectorsCalled.has(HAS_HUMAN_PROOF));
      assert.ok(!rpc.selectorsCalled.has(IS_VERIFIED_AGENT));
    } finally {
      rpc.close();
    }
  });

  it("help notes that the CLI defaults to testnet while the SDK defaults to mainnet", () => {
    const help = runCli([]);
    assert.match(help.stdout, /defaults to testnet/);
    assert.match(help.stdout, /default to mainnet/);
  });

  it("wait succeeds on live chain for known verified address", () => {
    if (!LIVE) return;
    const local = requireHarness();

    const sessionPath = createTempSessionPath();
    const init = runCli([
      "register",
      "init",
      "--mode",
      "wallet-free",
      "--chain",
      String(local.chainId),
      "--registry",
      local.registryAddress,
      "--rpc",
      local.rpcUrl,
      "--out",
      sessionPath,
    ]);
    assert.strictEqual(init.status, 0, init.stderr);

    const session = readJson<{ registration: { agentAddress: string } }>(
      sessionPath,
    );
    setHarnessAgent(session.registration.agentAddress, 101);

    const wait = runCli([
      "register",
      "wait",
      "--session",
      sessionPath,
      "--timeout-seconds",
      "40",
      "--poll-ms",
      "2000",
    ]);
    assert.strictEqual(wait.status, 0, wait.stderr);
    assert.match(wait.stdout, /"agentId":\s*"\d+"/);
  });

  it("wait succeeds for live deregistration", () => {
    if (!LIVE) return;
    const local = requireHarness();

    const sessionPath = createTempSessionPath();
    const init = runCli([
      "deregister",
      "init",
      "--mode",
      "wallet-free",
      "--agent-address",
      local.deployerAddress,
      "--chain",
      String(local.chainId),
      "--registry",
      local.registryAddress,
      "--rpc",
      local.rpcUrl,
      "--out",
      sessionPath,
    ]);
    assert.strictEqual(init.status, 0, init.stderr);

    const session = readJson<{ registration: { agentAddress: string } }>(
      sessionPath,
    );
    setHarnessAgent(session.registration.agentAddress, 0, false);

    const wait = runCli([
      "deregister",
      "wait",
      "--session",
      sessionPath,
      "--timeout-seconds",
      "40",
      "--poll-ms",
      "2000",
    ]);
    assert.strictEqual(wait.status, 0, wait.stderr);
    assert.match(wait.stdout, /"stage":\s*"onchain_deregistered"/);
  });
});
