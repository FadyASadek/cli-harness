import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { queryProcesses } from "../../lib/process-table.mjs";
import { createRun } from "../../lib/run-records.mjs";
import { captureWorktreeFingerprint, computeReadOnlyViolation } from "../../lib/relay/git-state.mjs";
import { startStartupSweep } from "../../lib/relay/sweep.mjs";
import {
  createRelaySandbox,
  isPidAlive,
  makeMockDriver,
  makeTestConfig,
  MOCK_WORKER_PATH,
  readRunRecords,
  RELAY_BIN,
  runRelaySync,
  spawnRelay,
  waitFor,
  watchPidsFile,
} from "./helpers/relay-fixture.mjs";

const WATCHDOG_WORKER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "helpers",
  "watchdog-worker.mjs",
);

const sandboxes = [];

function setupSandbox(prefix, { withGit = false } = {}) {
  const sb = createRelaySandbox(prefix);
  sandboxes.push(sb);
  if (withGit) sb.initGitRepo();
  sb.installDriver(
    makeMockDriver({
      id: "mock-watch",
      command: WATCHDOG_WORKER_PATH,
      lastMessageArgs: null,
    }),
  );
  sb.writeConfig(makeTestConfig({ worker: "mock-watch" }));
  const briefPath = sb.writeBrief("Milestone 4 relay test.\n");
  return { sb, briefPath };
}

function readResult(outDir) {
  return JSON.parse(fs.readFileSync(path.join(outDir, "result.json"), "utf8"));
}

function runPreloadedRelay(preloadPath, args, { env, sb, pidsFile, timeoutMs }) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(preloadPath).href, RELAY_BIN, ...args], {
      env,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    sb.trackPid(child.pid);
    const stopWatching = watchPidsFile(sb, pidsFile);
    let stderr = "";
    const finish = (cb) => {
      clearTimeout(timer);
      stopWatching();
      cb();
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(() => rejectRun(new Error(`relay timed out after ${timeoutMs}ms: ${stderr}`)));
    }, timeoutMs);
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", (err) => finish(() => rejectRun(err)));
    child.once("close", (status) => finish(() => resolveRun({ status, stderr })));
  });
}

async function spawnSurvivingOrphan(sb) {
  const runId = `orphan-${Date.now()}-${process.pid}`;
  const orphanOut = path.join(sb.root, "orphan-out");
  fs.mkdirSync(orphanOut, { recursive: true });
  const pidsFile = path.join(orphanOut, "orphan-pids.json");
  const cfg = {
    mode: "silent",
    durationMs: 60_000,
    ignoreSigterm: true,
    spawnChild: { count: 1, delayMs: 60_000, ignoreSigterm: true },
    pidsFile,
  };
  const spawnedAt = Date.now();
  const child = spawn(
    process.execPath,
    [WATCHDOG_WORKER_PATH, "--log-file", path.join(orphanOut, "worker.log")],
    {
      env: {
        ...sb.env,
        CLI_HARNESS_WORKER: "1",
        CLI_HARNESS_RUN_ID: runId,
        WATCHDOG_WORKER_CONFIG: JSON.stringify(cfg),
      },
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    },
  );
  child.unref();
  sb.trackPid(child.pid);

  await waitFor(() => fs.existsSync(pidsFile), 10_000);
  const pids = JSON.parse(fs.readFileSync(pidsFile, "utf8"));
  sb.trackPid(pids.childPids[0]);

  const procMap = await queryProcesses({ fresh: true });
  const workerProc = procMap?.get(child.pid);
  assert.ok(workerProc && typeof workerProc.startId === "number", "orphan worker must appear in process table");

  const deadRelay = spawnSync(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true });
  createRun(
    {
      runId,
      workerId: "mock-watch",
      outDir: orphanOut,
      relayPid: deadRelay.pid,
      relayStartId: spawnedAt - 500,
      relayCreatedAt: spawnedAt - 500,
      workerPid: child.pid,
      workerStartId: workerProc.startId,
      workerCreatedAt: workerProc.createdAt,
      workerName: workerProc.name,
      spawnedAt,
      startedAt: spawnedAt - 500,
      lastActivityAt: spawnedAt,
      status: "running",
    },
    sb.env,
  );

  return { runId, pids };
}

afterEach(async () => {
  while (sandboxes.length > 0) {
    await sandboxes.pop().cleanup();
  }
});

describe("relay startup background sweep and orphan cleanup", () => {
  it("coordinates Pass 1 retryRefused and Pass 2 follow-up, ignores foreign hosts, and isolates faults", async () => {
    const calls = [];
    const records = [
      { runId: "foreign-1", hostId: "other-host", status: "running", relayPid: 999991, terminateRefused: false, relayMissingSince: null },
      { runId: "refused-1", hostId: "local-host", status: "running", relayPid: 999992, terminateRefused: true, relayMissingSince: null },
      { runId: "fresh-1", hostId: "local-host", status: "running", relayPid: 999993, terminateRefused: false, relayMissingSince: null },
    ];

    const foreignCalls = [];
    const cancelForeign = startStartupSweep({
      ownRunId: "own-run",
      hostId: "local-host",
      list: () => [records[0]],
      sweep: async (opts) => {
        foreignCalls.push(opts);
        return { ended: 0, exited: 0, refused: 0 };
      },
      followUpDelayMs: 25,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    cancelForeign();
    assert.deepEqual(foreignCalls, []);

    const cancel = startStartupSweep({
      ownRunId: "own-run",
      hostId: "local-host",
      followUpDelayMs: 30,
      list: () => records,
      sweep: async (opts) => {
        calls.push(opts);
        if (calls.length === 1) return { ended: 0, exited: 0, refused: 1 };
        records[2].status = "orphan_ended";
        return { ended: 1, exited: 0, refused: 0 };
      },
    });
    await waitFor(() => calls.length === 2, 2_000);
    cancel();
    assert.equal(calls[0].retryRefused, true);
    assert.equal(calls[1].retryRefused, false);
    assert.equal(records[2].status, "orphan_ended");

    assert.doesNotThrow(() => {
      const stopBroken = startStartupSweep({
        ownRunId: "own-run",
        hostId: "local-host",
        list: () => { throw new Error("disk error"); },
      });
      stopBroken();
    });
    const stopReject = startStartupSweep({
      ownRunId: "own-run",
      hostId: "local-host",
      list: () => [{ runId: "dead-1", hostId: "local-host", status: "running", relayPid: 999994, terminateRefused: false, relayMissingSince: null }],
      sweep: async () => { throw new Error("sweep crash"); },
      followUpDelayMs: 20,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    stopReject();
  });

  it("cleans up a hard-killed relay record and a surviving orphan tree without delaying Relay 2 or touching a hand-started worker", async () => {
    const { sb, briefPath } = setupSandbox("relay-orphan-sweep-");

    // 1. Hand-started mock worker with NO run record must never be touched.
    const manualPidsFile = path.join(sb.root, "manual-pids.json");
    const manualWorker = spawn(process.execPath, [MOCK_WORKER_PATH], {
      env: {
        ...sb.env,
        MOCK_WORKER_MODE: "silent",
        MOCK_WORKER_DELAY_MS: "60000",
        MOCK_WORKER_PIDS_FILE: manualPidsFile,
      },
      stdio: "ignore",
      windowsHide: true,
    });
    sb.trackPid(manualWorker.pid);
    await waitFor(() => fs.existsSync(manualPidsFile), 5_000);

    // 2. Start Relay 1, wait for StartId/CreatedAt backfill, then kill Relay 1 hard.
    const out1 = path.join(sb.root, "out-1");
    const pids1File = path.join(sb.root, "relay1-pids.json");
    const relay1 = spawnRelay(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", out1, "--stall-min", "0"],
      {
        ...sb.env,
        WATCHDOG_WORKER_CONFIG: JSON.stringify({
          mode: "silent",
          durationMs: 60_000,
          spawnChild: { count: 1, delayMs: 60_000, ignoreSigterm: true },
          pidsFile: pids1File,
        }),
      },
    );
    sb.trackPid(relay1.pid);

    await waitFor(() => fs.existsSync(pids1File), 10_000);
    const pids1 = JSON.parse(fs.readFileSync(pids1File, "utf8"));
    sb.trackPid(pids1.pid);
    sb.trackPid(pids1.childPids[0]);

    const rec1 = await waitFor(() => {
      const r = readRunRecords(sb.env).find((entry) => entry.record.relayPid === relay1.pid)?.record;
      return r && typeof r.relayStartId === "number" && typeof r.workerStartId === "number" ? r : null;
    }, 15_000);

    process.kill(relay1.pid, "SIGKILL");
    await waitFor(() => !isPidAlive(relay1.pid), 5_000);

    // 3. Also seed a detached surviving orphan worker + child (survives on Windows too, where libuv job objects end attached children).
    const survivingOrphan = await spawnSurvivingOrphan(sb);

    // 4. Start Relay 2: must launch immediately (non-blocking) and sweep both dead-relay records by Pass 2 (5.1s).
    const out2 = path.join(sb.root, "out-2");
    const ready2 = path.join(sb.root, "ready-2.txt");
    const stop2 = path.join(sb.root, "stop-2.txt");
    const relay2 = spawnRelay(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", out2, "--stall-min", "0"],
      {
        ...sb.env,
        WATCHDOG_WORKER_CONFIG: JSON.stringify({
          mode: "stdout-pulse",
          intervalMs: 300,
          durationMs: 30_000,
          readyFile: ready2,
          stopFile: stop2,
        }),
      },
    );
    sb.trackPid(relay2.pid);
    const relay2Done = new Promise((resolve) => relay2.once("close", (code) => resolve(code)));

    await waitFor(() => fs.existsSync(ready2), 10_000);
    assert.equal(
      isPidAlive(survivingOrphan.pids.pid),
      true,
      "startup sweep must not block Relay 2 startup",
    );

    await waitFor(() => {
      if (isPidAlive(pids1.pid) || isPidAlive(pids1.childPids[0])) return false;
      if (isPidAlive(survivingOrphan.pids.pid) || isPidAlive(survivingOrphan.pids.childPids[0])) return false;
      const recs = readRunRecords(sb.env).map((entry) => entry.record);
      const r1 = recs.find((r) => r.runId === rec1.runId);
      const rOrphan = recs.find((r) => r.runId === survivingOrphan.runId);
      return (
        r1 &&
        (r1.status === "orphan_ended" || r1.status === "exited") &&
        rOrphan?.status === "orphan_ended"
      );
    }, 20_000, 150);

    // Hand-started mock worker with no record must remain alive and untouched.
    assert.equal(isPidAlive(manualWorker.pid), true, "hand-started mock worker must remain untouched");

    fs.writeFileSync(stop2, "stop\n", "utf8");
    assert.equal(await relay2Done, 0);
    assert.equal(readResult(out2).status, "completed");
  });
});

describe("relay interrupt handling (SIGINT / SIGTERM)", () => {
  it("terminates the worker tree including a SIGTERM-ignoring child and records status aborted on interrupt", async () => {
    const { sb, briefPath } = setupSandbox("relay-abort-");
    const pidsFile = path.join(sb.root, "abort-pids.json");
    const cfg = {
      mode: "silent",
      durationMs: 60_000,
      ignoreSigterm: true,
      spawnChild: { count: 1, delayMs: 60_000, ignoreSigterm: true },
      pidsFile,
    };

    const preload = path.join(sb.root, "emit-sigterm.mjs");
    fs.writeFileSync(
      preload,
      [
        'import fs from "node:fs";',
        `const pidsFile = ${JSON.stringify(pidsFile)};`,
        "const t = setInterval(() => {",
        "  if (fs.existsSync(pidsFile)) {",
        "    clearInterval(t);",
        '    setTimeout(() => process.emit("SIGTERM"), 150);',
        "  }",
        "}, 30);",
        "t.unref();",
      ].join("\n"),
      "utf8",
    );

    const res = await runPreloadedRelay(
      preload,
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", sb.outDir, "--stall-min", "0"],
      {
        env: { ...sb.env, WATCHDOG_WORKER_CONFIG: JSON.stringify(cfg) },
        sb,
        pidsFile,
        timeoutMs: 20_000,
      },
    );

    const expectedCode = 128 + (os.constants.signals.SIGTERM || 15);
    assert.equal(res.status, expectedCode, res.stderr);
    const result = readResult(sb.outDir);
    assert.equal(result.status, "aborted");
    assert.equal(result.reason, "aborted");
    assert.equal(result.signal, "SIGTERM");
    assert.equal(result.timeoutReason, null);

    const [{ record }] = readRunRecords(sb.env);
    assert.equal(record.status, "aborted");
    assert.equal(typeof record.finishedAt, "number");

    const pids = JSON.parse(fs.readFileSync(pidsFile, "utf8"));
    await waitFor(() => !isPidAlive(pids.pid) && !isPidAlive(pids.childPids[0]), 5_000);
    assert.equal(isPidAlive(pids.pid), false, "worker must be dead after relay SIGTERM");
    assert.equal(isPidAlive(pids.childPids[0]), false, "SIGTERM-ignoring child must be dead after relay SIGTERM");

    // Pipe-holder safety: worker exits immediately while child holds stdout/stderr open, then SIGINT arrives.
    const { sb: sbPipe, briefPath: pipeBrief } = setupSandbox("relay-abort-pipe-");
    const pipePids = path.join(sbPipe.root, "pipe-pids.json");
    const pipePreload = path.join(sbPipe.root, "emit-sigint.mjs");
    fs.writeFileSync(
      pipePreload,
      [
        'import fs from "node:fs";',
        `const pidsFile = ${JSON.stringify(pipePids)};`,
        "const t = setInterval(() => {",
        "  if (fs.existsSync(pidsFile)) {",
        "    clearInterval(t);",
        '    setTimeout(() => process.emit("SIGINT"), 200);',
        "  }",
        "}, 30);",
        "t.unref();",
      ].join("\n"),
      "utf8",
    );
    const pipeCfg = {
      exitImmediatelyWithPipeHolder: true,
      spawnChild: { count: 1, delayMs: 30_000, holdPipes: true },
      pidsFile: pipePids,
    };
    const pipeRes = await runPreloadedRelay(
      pipePreload,
      ["--brief", pipeBrief, "--cd", sbPipe.workDir, "--out-dir", sbPipe.outDir, "--stall-min", "0"],
      {
        env: { ...sbPipe.env, WATCHDOG_WORKER_CONFIG: JSON.stringify(pipeCfg) },
        sb: sbPipe,
        pidsFile: pipePids,
        timeoutMs: 15_000,
      },
    );
    assert.equal(pipeRes.status, 128 + (os.constants.signals.SIGINT || 2), pipeRes.stderr);
    assert.equal(readResult(sbPipe.outDir).status, "aborted");
    assert.equal(readResult(sbPipe.outDir).signal, "SIGINT");
  });
});

describe("relay --read-only worktree fingerprint enforcement", () => {
  it("stays inconclusive when git was readable for only one of the two captures", () => {
    const before = { source: "git", digest: "a" };
    assert.equal(computeReadOnlyViolation(true, before, { source: "walk", digest: "b" }), null);
    assert.equal(computeReadOnlyViolation(true, before, null), null);
    assert.equal(computeReadOnlyViolation(true, before, { source: "git", digest: "b" }), true);
  });

  it("notices a tracked file replaced by a plain folder", () => {
    const sb = createRelaySandbox("relay-ro-dir-");
    sandboxes.push(sb);
    sb.initGitRepo();
    const before = captureWorktreeFingerprint(sb.workDir);
    fs.rmSync(path.join(sb.workDir, "README.md"));
    fs.mkdirSync(path.join(sb.workDir, "README.md"));
    assert.equal(computeReadOnlyViolation(true, before, captureWorktreeFingerprint(sb.workDir)), true);
  });

  it("passes clean --read-only runs and fails with reason read_only_violated on file edit, rogue commit, or non-git change", () => {
    const sb = createRelaySandbox("relay-ro-git-");
    sandboxes.push(sb);
    sb.initGitRepo();

    const roWorker = path.join(sb.root, "ro-worker.mjs");
    fs.writeFileSync(
      roWorker,
      [
        'import { execFileSync } from "node:child_process";',
        'import fs from "node:fs";',
        "const action = process.env.RO_ACTION || 'clean';",
        "if (action === 'edit') fs.writeFileSync('README.md', '# modified\\n', 'utf8');",
        "if (action === 'commit') {",
        "  fs.writeFileSync('sneaky.txt', 'committed\\n', 'utf8');",
        "  execFileSync('git', ['add', 'sneaky.txt'], { windowsHide: true });",
        "  execFileSync('git', ['commit', '-m', 'chore: rogue commit'], { windowsHide: true });",
        "}",
        "process.stdout.write('plan output\\n');",
      ].join("\n"),
      "utf8",
    );
    sb.installDriver(makeMockDriver({ id: "mock-ro", command: roWorker, lastMessageArgs: null }));
    sb.writeConfig(makeTestConfig({ worker: "mock-ro" }));
    const briefPath = sb.writeBrief("Inspect repository without writing.\n");

    const cleanOut = path.join(sb.workDir, "ro-out-clean");
    const cleanRes = runRelaySync(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", cleanOut, "--read-only"],
      { ...sb.env, RO_ACTION: "clean" },
    );
    assert.equal(cleanRes.status, 0, cleanRes.stderr);
    const rClean = readResult(cleanOut);
    assert.equal(rClean.status, "completed");
    assert.equal(rClean.readOnly, true);
    assert.equal(rClean.readOnlyViolation, false);

    const editOut = path.join(sb.root, "ro-out-edit");
    const editRes = runRelaySync(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", editOut, "--read-only"],
      { ...sb.env, RO_ACTION: "edit" },
    );
    assert.equal(editRes.status, 1);
    const rEdit = readResult(editOut);
    assert.equal(rEdit.status, "failed");
    assert.equal(rEdit.reason, "read_only_violated");
    assert.equal(rEdit.readOnlyViolation, true);
    assert.equal(rEdit.workerExitCode, 0);

    const commitOut = path.join(sb.root, "ro-out-commit");
    const commitRes = runRelaySync(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", commitOut, "--read-only"],
      { ...sb.env, RO_ACTION: "commit" },
    );
    assert.equal(commitRes.status, 1);
    const rCommit = readResult(commitOut);
    assert.equal(rCommit.status, "failed");
    assert.equal(rCommit.reason, "read_only_violated");
    assert.equal(rCommit.readOnlyViolation, true);

    const nonGitDir = path.join(sb.root, "demo-app-nongit");
    fs.mkdirSync(nonGitDir, { recursive: true });
    fs.writeFileSync(path.join(nonGitDir, "README.md"), "# initial\n", "utf8");

    const ngCleanOut = path.join(sb.root, "ng-clean");
    const ngCleanRes = runRelaySync(
      ["--brief", briefPath, "--cd", nonGitDir, "--out-dir", ngCleanOut, "--read-only"],
      { ...sb.env, RO_ACTION: "clean" },
    );
    assert.equal(ngCleanRes.status, 0, ngCleanRes.stderr);
    assert.equal(readResult(ngCleanOut).readOnlyViolation, false);

    const ngEditOut = path.join(sb.root, "ng-edit");
    const ngEditRes = runRelaySync(
      ["--brief", briefPath, "--cd", nonGitDir, "--out-dir", ngEditOut, "--read-only"],
      { ...sb.env, RO_ACTION: "edit" },
    );
    assert.equal(ngEditRes.status, 1);
    const rNgEdit = readResult(ngEditOut);
    assert.equal(rNgEdit.status, "failed");
    assert.equal(rNgEdit.reason, "read_only_violated");
    assert.equal(rNgEdit.readOnlyViolation, true);
    assert.equal(rNgEdit.touchedFiles, null);
  });
});
