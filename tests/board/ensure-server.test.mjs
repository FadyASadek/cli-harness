import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { harnessPaths } from "../../lib/paths.mjs";
import { queryProcesses } from "../../lib/process-table.mjs";
import { ensureServer } from "../../live-board/ensure-server.mjs";
import { isPidAlive } from "../../live-board/lib/lock-file.mjs";
import { BOARD_APP_ID, BOARD_VERSION, probeBoardHealth } from "../../live-board/lib/server-health.mjs";
import { readServerState, stopBoardServer } from "../../live-board/lib/server-state.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ENSURE_SCRIPT = path.join(REPO_ROOT, "live-board", "ensure-server.mjs");
const SERVER_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, "live-board", "server.mjs")).href;

const tempDirs = [];
const activeClosers = [];
const trackedEnvs = [];
const trackedPids = [];

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-harness-ensure-"));
  tempDirs.push(root);
  const env = {
    ...process.env,
    CLI_HARNESS_TEST: "1",
    CLI_HARNESS_USER_HOME: root,
    CLI_HARNESS_HOME: path.join(root, ".cli-harness"),
  };
  trackedEnvs.push(env);
  return { root, env };
}

async function allocateFreePort() {
  const srv = net.createServer();
  await new Promise((resolveListen) => srv.listen(0, "127.0.0.1", resolveListen));
  const { port } = srv.address();
  await new Promise((resolveClose) => srv.close(resolveClose));
  return port;
}

function killPidBestEffort(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

afterEach(async () => {
  while (activeClosers.length > 0) {
    await activeClosers.pop()();
  }
  while (trackedEnvs.length > 0) {
    const env = trackedEnvs.pop();
    try {
      await stopBoardServer({ env });
    } catch {
      // Best-effort cleanup.
    }
  }
  while (trackedPids.length > 0) {
    killPidBestEffort(trackedPids.pop());
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function runEnsureCli(env, { cwd, args = [], timeoutMs = 12_000 } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [ENSURE_SCRIPT, ...args], {
      env,
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      rejectRun(new Error(`ensure-server timed out after ${timeoutMs}ms (stdout=${stdout}, stderr=${stderr})`));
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
      resolveRun({ code, stdout, stderr });
    });
  });
}

describe("live-board/ensure-server.mjs detached start, version restart, and races", { timeout: 45_000 }, () => {
  it("starts a detached server without holding stdio open, writes state file, and reuses the same server", async () => {
    const sb = makeSandbox();
    const port = await allocateFreePort();
    const env = { ...sb.env, CLI_HARNESS_PORT: String(port) };

    const helpRes = await runEnsureCli(env, { args: ["--help"] });
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /Usage:/i);

    const startedAt = Date.now();
    const first = await runEnsureCli(env);
    const elapsedMs = Date.now() - startedAt;

    assert.equal(first.code, 0, `ensure-server failed: ${first.stderr}`);
    assert.equal(first.stdout.trim(), `http://127.0.0.1:${port}`);
    assert.ok(elapsedMs < 8_000, `ensure-server took too long (${elapsedMs}ms)`);

    const health1 = await probeBoardHealth(port);
    assert.equal(health1.status, BOARD_APP_ID);
    assert.equal(health1.version, BOARD_VERSION);
    trackedPids.push(health1.pid);
    assert.equal(isPidAlive(health1.pid), true);

    const state = readServerState(env);
    assert.ok(state);
    assert.equal(state.pid, health1.pid);
    assert.equal(state.port, port);
    assert.equal(state.version, BOARD_VERSION);
    assert.equal(typeof state.startId, "number");

    if (process.platform === "win32") {
      const procs = await queryProcesses({ fresh: true });
      const serverProc = procs?.get(health1.pid);
      assert.ok(serverProc, "server process must appear in process table");
      const parent = procs.get(serverProc.parentPid);
      assert.equal(
        parent?.name?.toLowerCase(),
        "wmiprvse.exe",
        "on Windows the server must launch via WMI so caller pipes/jobs are never inherited",
      );
    }

    const second = await runEnsureCli(env);
    assert.equal(second.code, 0, `second ensure-server failed: ${second.stderr}`);
    assert.equal(second.stdout.trim(), `http://127.0.0.1:${port}`);
    const health2 = await probeBoardHealth(port);
    assert.equal(health2.pid, health1.pid);
  });

  it("does not lock the caller cwd and converges two racing starts onto one server", async () => {
    const sb = makeSandbox();
    const callerDir = path.join(sb.root, "disposable-worktree");
    fs.mkdirSync(callerDir, { recursive: true });
    const port = await allocateFreePort();
    const env = { ...sb.env, CLI_HARNESS_PORT: String(port) };

    const [runA, runB] = await Promise.all([
      runEnsureCli(env, { cwd: callerDir }),
      runEnsureCli(env, { cwd: callerDir }),
    ]);
    assert.equal(runA.code, 0, `race A failed: ${runA.stderr}`);
    assert.equal(runB.code, 0, `race B failed: ${runB.stderr}`);
    assert.equal(runA.stdout.trim(), `http://127.0.0.1:${port}`);
    assert.equal(runB.stdout.trim(), `http://127.0.0.1:${port}`);

    const health = await probeBoardHealth(port);
    assert.equal(health.status, BOARD_APP_ID);
    trackedPids.push(health.pid);

    // On Windows, rmdirSync throws EBUSY if the server inherited callerDir as cwd.
    fs.rmdirSync(callerDir);
    assert.equal(fs.existsSync(callerDir), false);
    assert.equal(isPidAlive(health.pid), true);

    // Same-process parallel cold calls also converge cleanly onto one PID.
    const sb2 = makeSandbox();
    const coldPort = await allocateFreePort();
    const coldEnv = { ...sb2.env, CLI_HARNESS_PORT: String(coldPort) };
    const [inProcA, inProcB] = await Promise.all([
      ensureServer({ port: coldPort, env: coldEnv }),
      ensureServer({ port: coldPort, env: coldEnv }),
    ]);
    trackedPids.push(inProcA.pid);
    assert.equal(inProcA.pid, inProcB.pid);
    assert.equal([inProcA.started, inProcB.started].filter(Boolean).length, 1);
  });

  it("restarts an already-running board server of another version after verifying pid and startId", async () => {
    const sb = makeSandbox();
    const port = await allocateFreePort();
    const env = { ...sb.env, CLI_HARNESS_PORT: String(port) };

    const oldBootScript = [
      `import { createBoardServer } from ${JSON.stringify(SERVER_MODULE_URL)};`,
      `const srv = createBoardServer({ port: ${port}, version: "0.0.1-old", sweepIntervalMs: 0 });`,
      `await srv.start();`,
      `process.on("SIGTERM", () => void srv.close().then(() => process.exit(0)));`,
    ].join("\n");

    const oldChild = spawn(process.execPath, ["--input-type=module", "-e", oldBootScript], {
      env,
      windowsHide: true,
      stdio: "ignore",
    });
    trackedPids.push(oldChild.pid);

    const deadline = Date.now() + 8_000;
    let oldHealth = null;
    while (Date.now() < deadline) {
      const probe = await probeBoardHealth(port, { timeoutMs: 500 });
      if (probe.status === BOARD_APP_ID) {
        oldHealth = probe;
        break;
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(oldHealth, "old-version board server did not start in time");
    assert.equal(oldHealth.version, "0.0.1-old");
    assert.equal(oldHealth.pid, oldChild.pid);

    const upgraded = await ensureServer({ port, env });
    trackedPids.push(upgraded.pid);
    assert.equal(upgraded.started, true);
    assert.equal(upgraded.restarted, true);
    assert.equal(upgraded.version, BOARD_VERSION);
    assert.notEqual(upgraded.pid, oldChild.pid);

    const newHealth = await probeBoardHealth(port);
    assert.equal(newHealth.status, BOARD_APP_ID);
    assert.equal(newHealth.version, BOARD_VERSION);
    assert.equal(newHealth.pid, upgraded.pid);
    assert.equal(isPidAlive(oldChild.pid), false, "old-version server process must be ended");
  });

  it("refuses foreign ports, handles slow timeout recovery, and never spawns a second server when lock is held", async () => {
    const sb = makeSandbox();

    // 1. Foreign HTTP server
    const foreignHttp = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain", Connection: "close" });
      res.end("other app");
    });
    await new Promise((r) => foreignHttp.listen(0, "127.0.0.1", r));
    activeClosers.push(
      () =>
        new Promise((r) => {
          foreignHttp.close(() => r());
          foreignHttp.closeAllConnections?.();
        }),
    );
    const httpPort = foreignHttp.address().port;
    const httpRes = await runEnsureCli({ ...sb.env, CLI_HARNESS_PORT: String(httpPort) });
    assert.equal(httpRes.code, 1);
    assert.match(httpRes.stderr, /another program/i);

    // 2. Slow recovering same-version board server
    let reqCount = 0;
    const heldSockets = new Set();
    const slowSrv = http.createServer((req, res) => {
      reqCount += 1;
      heldSockets.add(req.socket);
      req.socket.once("close", () => heldSockets.delete(req.socket));
      if (reqCount === 1) return;
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify({ app: BOARD_APP_ID, version: BOARD_VERSION, pid: process.pid, startId: 1 }));
    });
    await new Promise((r) => slowSrv.listen(0, "127.0.0.1", r));
    activeClosers.push(
      () =>
        new Promise((r) => {
          for (const s of heldSockets) s.destroy();
          slowSrv.close(() => r());
          slowSrv.closeAllConnections?.();
        }),
    );
    const slowPort = slowSrv.address().port;
    const recovered = await ensureServer({ port: slowPort, env: { ...sb.env, CLI_HARNESS_PORT: String(slowPort) } });
    assert.equal(recovered.pid, process.pid);
    assert.equal(recovered.started, false);
    assert.ok(reqCount >= 2);

    // 3. Held live startup lock -> never spawns a server
    const unusedPort = await allocateFreePort();
    const lockDir = harnessPaths(sb.env).home;
    fs.mkdirSync(lockDir, { recursive: true });
    const lockPath = path.join(lockDir, ".server-start.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, nonce: "held", at: Date.now() }), "utf8");
    await assert.rejects(
      () => ensureServer({ port: unusedPort, env: { ...sb.env, CLI_HARNESS_PORT: String(unusedPort) } }),
      /startup lock/i,
    );
    assert.equal((await probeBoardHealth(unusedPort, { timeoutMs: 300 })).status, "unused");
    fs.unlinkSync(lockPath);
  });
});
