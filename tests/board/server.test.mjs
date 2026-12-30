import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { harnessPaths } from "../../lib/paths.mjs";
import { currentHostId } from "../../lib/process-table.mjs";
import { createRun } from "../../lib/run-records.mjs";
import { writeSession } from "../../lib/session-records.mjs";
import { computePageCsp } from "../../live-board/lib/csp.mjs";
import { BOARD_APP_ID, BOARD_VERSION } from "../../live-board/lib/server-health.mjs";
import {
  readServerState,
  serverStatePath,
  stopBoardServer,
  writeServerState,
} from "../../live-board/lib/server-state.mjs";
import { createBoardServer } from "../../live-board/server.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SERVER_SCRIPT = path.join(REPO_ROOT, "live-board", "server.mjs");

const tempDirs = [];
const activeClosers = [];

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-harness-server-"));
  tempDirs.push(root);
  const workDir = path.join(root, "acme-shop");
  fs.mkdirSync(workDir, { recursive: true });
  return {
    root,
    workDir,
    env: {
      ...process.env,
      CLI_HARNESS_TEST: "1",
      CLI_HARNESS_USER_HOME: root,
      CLI_HARNESS_HOME: path.join(root, ".cli-harness"),
      CLI_HARNESS_PORT: "0",
    },
  };
}

function trackCloser(fn) {
  activeClosers.push(fn);
}

afterEach(async () => {
  while (activeClosers.length > 0) {
    await activeClosers.pop()();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function sendHttpRequest(port, { method = "GET", reqPath = "/", headers = {} } = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const finalHeaders = { Host: `127.0.0.1:${port}`, ...headers };
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers: finalHeaders }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        resolveReq({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", rejectReq);
    req.end();
  });
}

function sendRawTcpRequest(port, rawHttp) {
  return new Promise((resolveRaw, rejectRaw) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawHttp);
    });
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => resolveRaw(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", rejectRaw);
    socket.setTimeout(3_000, () => {
      socket.destroy();
      rejectRaw(new Error("raw TCP request timed out"));
    });
  });
}

function runNodeScript(scriptPath, env, timeoutMs = 8_000) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [scriptPath], {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      rejectRun(new Error(`Timed out running ${scriptPath}`));
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ status: code, stdout, stderr });
    });
  });
}

function assertBaseSecurityHeaders(headers) {
  assert.equal(headers["x-content-type-options"], "nosniff");
  assert.equal(headers["cache-control"], "no-store");
  assert.equal(headers["cross-origin-resource-policy"], "same-origin");
  const csp = headers["content-security-policy"] || "";
  assert.match(csp, /default-src 'none'/);
  assert.equal(csp.includes("'unsafe-inline'"), false, `CSP must not allow unsafe-inline: ${csp}`);
  for (const key of Object.keys(headers)) {
    assert.equal(key.toLowerCase().startsWith("access-control-"), false, `unexpected CORS header: ${key}`);
  }
}

describe("live-board/server.mjs routes, strict CSP, security checks, and state file", { timeout: 30_000 }, () => {
  it("serves index.html with SHA-256 hash CSP (no unsafe-inline), returns 503 when missing, and manages state file ownership", async () => {
    const sb = makeSandbox();
    const indexPath = path.join(sb.root, "page.html");
    const fakeStartId = 1_798_000_123_456;

    const srv = createBoardServer({
      port: 0,
      env: sb.env,
      indexPath,
      queryProcesses: async () => new Map(),
      sweepIntervalMs: 0,
      getSelfStartId: async () => fakeStartId,
    });
    const { port } = await srv.start();
    trackCloser(() => srv.close());

    // State file written on start with pid, startId, version, port
    const state = readServerState(sb.env);
    assert.ok(state);
    assert.equal(state.pid, process.pid);
    assert.equal(state.startId, fakeStartId);
    assert.equal(state.version, BOARD_VERSION);
    assert.equal(state.port, port);

    const missing = await sendHttpRequest(port, { reqPath: "/" });
    assert.equal(missing.statusCode, 503);
    assertBaseSecurityHeaders(missing.headers);

    const htmlBody = "<!doctype html><style>body{margin:0}</style><script>console.log(1)</script>";
    fs.writeFileSync(indexPath, htmlBody, "utf8");

    const okGet = await sendHttpRequest(port, { reqPath: "/" });
    assert.equal(okGet.statusCode, 200);
    assert.match(okGet.headers["content-type"], /^text\/html/);
    assert.equal(okGet.body, htmlBody);
    assertBaseSecurityHeaders(okGet.headers);
    assert.equal(okGet.headers["content-security-policy"], computePageCsp(htmlBody));
    assert.match(okGet.headers["content-security-policy"], /script-src 'sha256-[A-Za-z0-9+/=]+'/);
    assert.match(okGet.headers["content-security-policy"], /style-src 'sha256-[A-Za-z0-9+/=]+'/);
    assert.match(okGet.headers["content-security-policy"], /style-src-attr 'none'/);

    const okHead = await sendHttpRequest(port, { method: "HEAD", reqPath: "/" });
    assert.equal(okHead.statusCode, 200);
    assert.equal(okHead.body, "");
    assert.equal(Number(okHead.headers["content-length"]), Buffer.byteLength(htmlBody));

    await srv.close();
    assert.equal(fs.existsSync(serverStatePath(sb.env)), false, "close must remove owned state file");

    // Closing a server must NOT remove a state file already replaced by a different pid/startId
    const srv2 = createBoardServer({
      port: 0,
      env: sb.env,
      indexPath,
      queryProcesses: async () => new Map(),
      sweepIntervalMs: 0,
      getSelfStartId: async () => fakeStartId,
    });
    await srv2.start();
    writeServerState({ pid: process.pid + 1, startId: fakeStartId + 50, version: BOARD_VERSION, port: 49999 }, sb.env);
    await srv2.close();
    assert.equal(readServerState(sb.env)?.pid, process.pid + 1);
  });

  it("enforces Host allowlist, strict /api/* Sec-Fetch-Site rules, GET/HEAD allowlist, and path traversal refusal", async () => {
    const sb = makeSandbox();
    const srv = createBoardServer({
      port: 0,
      env: sb.env,
      indexPath: path.join(sb.root, "missing.html"),
      queryProcesses: async () => new Map(),
      sweepIntervalMs: 0,
      getSelfStartId: async () => 555_000,
    });
    const { port } = await srv.start();
    trackCloser(() => srv.close());

    for (const validHost of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`]) {
      const res = await sendHttpRequest(port, { reqPath: "/api/health", headers: { Host: validHost } });
      assert.equal(res.statusCode, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.app, BOARD_APP_ID);
      assert.equal(body.version, BOARD_VERSION);
      assert.equal(body.pid, process.pid);
      assert.equal(body.startId, 555_000);
      assertBaseSecurityHeaders(res.headers);
    }

    for (const badHost of [`evil.example:${port}`, `127.0.0.1:${port + 1}`, "127.0.0.1", "localhost"]) {
      const res = await sendHttpRequest(port, { reqPath: "/api/health", headers: { Host: badHost } });
      assert.equal(res.statusCode, 403, `expected 403 for Host ${badHost}`);
      assertBaseSecurityHeaders(res.headers);
    }

    const rawNoHost = await sendRawTcpRequest(port, "GET /api/health HTTP/1.0\r\nConnection: close\r\n\r\n");
    assert.match(rawNoHost, /^HTTP\/1\.1 403 /);

    // /api/* requires Sec-Fetch-Site to be absent, same-origin, or none (Locked Decision #10)
    for (const okSite of [undefined, "same-origin", "none"]) {
      const headers = okSite === undefined ? {} : { "Sec-Fetch-Site": okSite };
      const res = await sendHttpRequest(port, { reqPath: "/api/health", headers });
      assert.equal(res.statusCode, 200, `expected 200 for /api/health with Sec-Fetch-Site=${String(okSite)}`);
    }
    for (const badSite of ["cross-site", "same-site", "unexpected"]) {
      const res = await sendHttpRequest(port, { reqPath: "/api/state", headers: { "Sec-Fetch-Site": badSite } });
      assert.equal(res.statusCode, 403, `expected 403 for /api/state with Sec-Fetch-Site=${badSite}`);
      assertBaseSecurityHeaders(res.headers);
    }

    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const res = await sendHttpRequest(port, { method, reqPath: "/api/state" });
      assert.equal(res.statusCode, 405);
      assert.equal(res.headers.allow, "GET, HEAD");
      assertBaseSecurityHeaders(res.headers);
    }

    for (const badPath of ["/../server.mjs", "/%2e%2e/server.mjs", "/..%5cserver.mjs", "/server.mjs"]) {
      const res = await sendHttpRequest(port, { reqPath: badPath });
      assert.ok(res.statusCode === 400 || res.statusCode === 404);
      assertBaseSecurityHeaders(res.headers);
    }

    // Query string characters must never trigger path traversal 400
    const safeQuery = await sendHttpRequest(port, { reqPath: "/api/health?note=..%5c%2e" });
    assert.equal(safeQuery.statusCode, 200);
  });

  it("gates process-table sweeps to active page (<=30s) or missing relay, and prunes once per hour", async () => {
    const sb = makeSandbox();
    const localHost = currentHostId();
    let fakeNow = 1_798_000_000_000;
    let sweepCalls = 0;
    let pruneCalls = 0;
    let queryCalls = 0;

    // Create a running record whose relayPid is alive (process.pid)
    const runHandle = createRun(
      {
        runId: "run-alive-relay",
        hostId: localHost,
        relayPid: process.pid,
        relayStartId: 1000,
        workerPid: 55555,
        startedAt: fakeNow - 10_000,
      },
      sb.env,
    );

    const srv = createBoardServer({
      port: 0,
      env: sb.env,
      indexPath: path.join(sb.root, "missing.html"),
      now: () => fakeNow,
      hostId: localHost,
      sweepIntervalMs: 0,
      getSelfStartId: async () => 12345,
      queryProcesses: async () => {
        queryCalls += 1;
        return new Map();
      },
      runSweep: async () => {
        sweepCalls += 1;
        return { ended: 0, exited: 0, refused: 0 };
      },
      runPrune: () => {
        pruneCalls += 1;
        return { prunedRecords: 0, prunedDirs: 0, prunedIds: [] };
      },
    });
    const { port } = await srv.start();
    trackCloser(() => srv.close());

    assert.equal(pruneCalls, 1, "initial startup prune must run once");

    // 1. No page asked and relay is alive -> sweep skips process table completely
    await srv.runMaintenanceSweep();
    assert.equal(sweepCalls, 0);
    assert.equal(queryCalls, 0);
    assert.equal(pruneCalls, 1);

    // 2. Page calls /api/state -> within 30s sweep DOES run
    const stateRes = await sendHttpRequest(port, { reqPath: "/api/state" });
    assert.equal(stateRes.statusCode, 200);
    fakeNow += 29_000;
    await srv.runMaintenanceSweep();
    assert.equal(sweepCalls, 1);

    // 3. Past 30s since last page request and relay still alive -> sweep skips again; +30m does not prune yet
    fakeNow += 30 * 60 * 1000;
    await srv.runMaintenanceSweep();
    assert.equal(sweepCalls, 1);
    assert.equal(pruneCalls, 1);

    // 4. Relay disappears (dead PID) -> sweep runs even with no recent page request; +60m triggers hourly prune
    runHandle.update({ relayPid: 999_999_999 });
    fakeNow += 30 * 60 * 1000;
    await srv.runMaintenanceSweep();
    assert.equal(sweepCalls, 2, "missing relay must trigger sweep even when idle");
    assert.equal(pruneCalls, 2, "hourly prune must run once an hour has elapsed");
  });

  it("handles EADDRINUSE: exits 0 for same-version board, exits 1 for version mismatch or foreign server", async () => {
    const sb = makeSandbox();
    const sameSrv = createBoardServer({
      port: 0,
      env: sb.env,
      indexPath: path.join(sb.root, "missing.html"),
      queryProcesses: async () => new Map(),
      sweepIntervalMs: 0,
      getSelfStartId: async () => 1001,
    });
    const { port: samePort } = await sameSrv.start();
    trackCloser(() => sameSrv.close());

    const sameStart = await runNodeScript(SERVER_SCRIPT, { ...sb.env, CLI_HARNESS_PORT: String(samePort) });
    assert.equal(sameStart.status, 0, `expected exit 0 on same-version board, stderr: ${sameStart.stderr}`);

    const oldSrv = createBoardServer({
      port: 0,
      env: sb.env,
      version: "0.0.1-old",
      indexPath: path.join(sb.root, "missing.html"),
      queryProcesses: async () => new Map(),
      sweepIntervalMs: 0,
      getSelfStartId: async () => 1002,
    });
    const { port: oldPort } = await oldSrv.start();
    trackCloser(() => oldSrv.close());

    const oldStart = await runNodeScript(SERVER_SCRIPT, { ...sb.env, CLI_HARNESS_PORT: String(oldPort) });
    assert.equal(oldStart.status, 1);
    assert.match(oldStart.stderr, /version 0\.0\.1-old/i);

    const foreign = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end('{"app":"other-service"}');
    });
    await new Promise((resolveListen) => foreign.listen(0, "127.0.0.1", resolveListen));
    trackCloser(
      () =>
        new Promise((resolveClose) => {
          foreign.close(() => resolveClose());
          foreign.closeAllConnections?.();
        }),
    );
    const foreignPort = foreign.address().port;

    const foreignStart = await runNodeScript(SERVER_SCRIPT, { ...sb.env, CLI_HARNESS_PORT: String(foreignPort) });
    assert.equal(foreignStart.status, 1);
    assert.match(foreignStart.stderr, /another program/i);
  });

  it("stopBoardServer refuses to kill when state file is missing, health mismatches, or startId mismatches", async () => {
    const sb = makeSandbox();
    const killed = [];
    const terminatePid = async (pid) => {
      killed.push(pid);
    };

    // 1. Missing state file
    const noState = await stopBoardServer({ env: sb.env, terminatePid });
    assert.deepEqual(noState, { stopped: false, reason: "no_state_file" });

    // 2. Mismatched startId in live OS process table -> refused!
    writeServerState({ pid: 42424, startId: 1000, version: BOARD_VERSION, port: 49123 }, sb.env);
    const badStart = await stopBoardServer({
      env: sb.env,
      probeHealth: async () => ({ status: BOARD_APP_ID, pid: 42424, version: BOARD_VERSION, startId: 1000 }),
      queryProc: async () => ({ pid: 42424, startId: 9999 }),
      terminatePid,
    });
    assert.equal(badStart.stopped, false);
    assert.equal(badStart.reason, "identity_mismatch");
    assert.deepEqual(killed, []);

    // 3. Foreign /api/health -> refused!
    const badHealth = await stopBoardServer({
      env: sb.env,
      probeHealth: async () => ({ status: "foreign", reason: "other app" }),
      queryProc: async () => ({ pid: 42424, startId: 1000 }),
      terminatePid,
    });
    assert.equal(badHealth.stopped, false);
    assert.equal(badHealth.reason, "health_mismatch");
    assert.deepEqual(killed, []);

    // 4. All three match -> kills ONLY that PID and removes state file!
    let alive = true;
    const goodStop = await stopBoardServer({
      env: sb.env,
      probeHealth: async () =>
        alive
          ? { status: BOARD_APP_ID, pid: 42424, version: BOARD_VERSION, startId: 1000 }
          : { status: "unused" },
      queryProc: async () => (alive ? { pid: 42424, startId: 1000 } : null),
      terminatePid: async (pid) => {
        killed.push(pid);
        alive = false;
      },
    });
    assert.equal(goodStop.stopped, true);
    assert.deepEqual(killed, [42424]);
    assert.equal(readServerState(sb.env), null);
  });

  it("skips collectState when response is already closed and serves XSS payloads as plain JSON", async () => {
    const sb = makeSandbox();
    const xss = '<script>alert("x")</script>';
    writeSession({ slug: "acme--xss", orchestrator: "codex", sessionId: "ses-xss", titleEn: xss }, sb.env);

    let queryCalls = 0;
    const srv = createBoardServer({
      port: 0,
      env: sb.env,
      indexPath: path.join(sb.root, "missing.html"),
      sweepIntervalMs: 0,
      getSelfStartId: async () => 777,
      queryProcesses: async () => {
        queryCalls += 1;
        return new Map();
      },
    });
    const { port } = await srv.start();
    trackCloser(() => srv.close());

    const fakeReq = {
      method: "GET",
      url: "/api/state",
      headers: { host: `127.0.0.1:${port}` },
      socket: { destroyed: true },
    };
    const fakeRes = {
      destroyed: true,
      writableEnded: false,
      closed: true,
      headersSent: false,
      writeHead() {
        throw new Error("must not write headers");
      },
      end() {
        throw new Error("must not end");
      },
      destroy() {},
    };
    srv.server.emit("request", fakeReq, fakeRes);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(queryCalls, 0);

    const stateRes = await sendHttpRequest(port, { reqPath: "/api/state" });
    assert.equal(stateRes.statusCode, 200);
    assert.equal(JSON.parse(stateRes.body).sessions[0].titleEn, xss);
    assert.equal(fs.existsSync(harnessPaths(sb.env).sessions), true);
  });
});
