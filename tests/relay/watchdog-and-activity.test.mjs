import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  captureLinuxGitActivitySnapshot,
  captureNonGitActivitySnapshot,
  computeLinuxPollIntervalMs,
  createLogActivityReader,
} from "../../lib/relay/activity.mjs";
import { createActivityThrottler, createStallWatchdog } from "../../lib/relay/watchdog.mjs";
import {
  createRelaySandbox,
  isPidAlive,
  makeMockDriver,
  makeTestConfig,
  readRunRecords,
  spawnRelay,
  waitFor,
} from "./helpers/relay-fixture.mjs";

const WATCHDOG_WORKER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "helpers",
  "watchdog-worker.mjs",
);
const HEARTBEAT_PATTERNS = [
  "^HB_FETCH\\s+.*$",
  "^HB_TOKEN\\s+expiry=.*$",
];

const sandboxes = [];

function setupWatchdogSandbox(prefix = "relay-m3-", { withGit = false } = {}) {
  const sb = createRelaySandbox(prefix);
  sandboxes.push(sb);
  if (withGit) sb.initGitRepo();
  sb.installDriver(
    makeMockDriver({
      id: "mock-watch",
      command: WATCHDOG_WORKER_PATH,
      lastMessageArgs: null,
      activity: {
        ignoreLogPatterns: HEARTBEAT_PATTERNS,
      },
    }),
  );
  sb.writeConfig(makeTestConfig({ worker: "mock-watch" }));
  const briefPath = sb.writeBrief("Watchdog test task.\n");
  return { sb, briefPath };
}

function runRelayAsync(args, env, sb) {
  return new Promise((resolve) => {
    const child = spawnRelay(args, env);
    sb.trackPid(child.pid);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function readResult(outDir) {
  return JSON.parse(fs.readFileSync(path.join(outDir, "result.json"), "utf8"));
}

afterEach(() => {
  while (sandboxes.length > 0) {
    sandboxes.pop().cleanup();
  }
});

describe("relay activity monitor and stall watchdog unit behavior", () => {
  it("handles ignoreLogPatterns, partial lines, truncation, POSIX inode rotation, bursts, and unreadable logs", () => {
    const sb = createRelaySandbox("relay-log-unit-");
    sandboxes.push(sb);
    const logPath = path.join(sb.root, "worker.log");
    const chunks = [];

    const reader = createLogActivityReader({
      logPath,
      ignoreLogPatterns: HEARTBEAT_PATTERNS,
      onChunk: (buf) => chunks.push(buf.toString("utf8")),
      maxReadBytes: 256,
    });

    // Missing file -> false.
    assert.equal(reader.poll(), false);

    // Ignored heartbeats + blank lines -> false.
    fs.writeFileSync(logPath, "HB_FETCH id=1\r\n   \nHB_TOKEN expiry=2027\n", "utf8");
    assert.equal(reader.poll(), false);

    // mtime-only touch without size growth -> false.
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(logPath, future, future);
    assert.equal(reader.poll(), false);

    // Heartbeat split across two polls -> false on both halves.
    fs.appendFileSync(logPath, "HB_TOKEN ", "utf8");
    assert.equal(reader.poll(), false);
    fs.appendFileSync(logPath, "expiry=2028\n", "utf8");
    assert.equal(reader.poll(), false);

    // Active line split across two polls -> false until newline arrives, then true.
    fs.appendFileSync(logPath, "model step ", "utf8");
    assert.equal(reader.poll(), false);
    fs.appendFileSync(logPath, "completed\n", "utf8");
    assert.equal(reader.poll(), true);

    // Truncation rewritten with heartbeat only -> resets offset, returns false.
    fs.writeFileSync(logPath, "HB_FETCH id=2\n", "utf8");
    assert.equal(reader.poll(), false);

    // Truncation rewritten with shorter active line -> resets offset, returns true.
    fs.writeFileSync(logPath, "ok\n", "utf8");
    assert.equal(reader.poll(), true);

    // Over-bound burst (> 256 bytes) conservatively returns true even if only heartbeats.
    const prevParsed = reader.getParsedOffset();
    fs.appendFileSync(logPath, "HB_FETCH id=burst\n".repeat(25), "utf8");
    assert.equal(reader.poll(), true);
    assert.equal(reader.getParsedOffset(), prevParsed, "over-bound burst leaves parsedOffset for exit drain");
    assert.ok(chunks.join("").includes("model step completed"));

    // Simulated POSIX rename-and-recreate rotation where new file is LARGER than previous offset.
    let fakeIno = 100;
    let fakeContent = "HB_FETCH first\n";
    const posixReader = createLogActivityReader({
      logPath: "/virtual/worker.log",
      ignoreLogPatterns: HEARTBEAT_PATTERNS,
      platform: "linux",
      statFile: () => ({ size: Buffer.byteLength(fakeContent), ino: fakeIno, dev: 1 }),
      readRange: (_p, offset, len) => Buffer.from(fakeContent).subarray(offset, offset + len),
    });
    assert.equal(posixReader.poll(), false);
    fakeIno = 200;
    fakeContent = "HB_FETCH rotated\nreal rotated line\n";
    assert.equal(posixReader.poll(), true, "inode change must re-read rotated file from offset 0");

    // Unreadable stat/read errors conservatively return true so unreadable logs never cause false stalls.
    const unreadable = createLogActivityReader({
      logPath: "/virtual/denied.log",
      statFile: () => {
        const err = new Error("denied");
        err.code = "EACCES";
        throw err;
      },
    });
    assert.equal(unreadable.poll(), true);
  });

  it("resets awake idle time after a sleep gap, disables stall when watcher is unhealthy, and throttles lastActivityAt", () => {
    const sb = createRelaySandbox("relay-sleep-unit-");
    sandboxes.push(sb);
    const missingLog = () => {
      const err = new Error("ENOENT");
      err.code = "ENOENT";
      throw err;
    };

    let now = 1_000_000;
    let stalls = 0;
    const fakeWatcher = new EventEmitter();
    fakeWatcher.close = () => {};

    const watchdog = createStallWatchdog({
      workdir: sb.workDir,
      outDir: sb.outDir,
      logPath: path.join(sb.outDir, "worker.log"),
      stallMin: 1,
      onStall: () => { stalls += 1; },
      clock: () => now,
      platform: "win32",
      watchDir: () => fakeWatcher,
      statFile: missingLog,
      autoStart: false,
    });

    try {
      for (let i = 0; i < 5; i += 1) {
        now += 10_000;
        watchdog.tick();
      }
      assert.equal(stalls, 0);

      // System sleep gap (45s > 30s sleepGapMs) resets accumulated 50s idle time back to 0.
      now += 45_000;
      watchdog.tick();
      assert.equal(stalls, 0);

      for (let i = 0; i < 5; i += 1) {
        now += 10_000;
        watchdog.tick();
      }
      assert.equal(stalls, 0);

      now += 10_000;
      watchdog.tick();
      assert.equal(stalls, 1);
    } finally {
      watchdog.stop();
    }

    // Watcher failure disables stall termination completely.
    let nowBroken = 2_000_000;
    let brokenStalls = 0;
    const brokenWatchdog = createStallWatchdog({
      workdir: sb.workDir,
      outDir: sb.outDir,
      logPath: path.join(sb.outDir, "worker.log"),
      stallMin: 1,
      onStall: () => { brokenStalls += 1; },
      clock: () => nowBroken,
      platform: "darwin",
      watchDir: () => { throw new Error("EMFILE"); },
      statFile: missingLog,
      pathExists: () => false,
      autoStart: false,
    });
    try {
      for (let i = 0; i < 15; i += 1) {
        nowBroken += 10_000;
        brokenWatchdog.tick();
      }
      assert.equal(brokenStalls, 0);
    } finally {
      brokenWatchdog.stop();
    }

    // 15s activity throttle.
    const patches = [];
    const throttler = createActivityThrottler({
      runHandle: { update: (patch) => patches.push(patch) },
      initialAt: 50_000,
    });
    assert.equal(throttler(55_000), false);
    assert.equal(throttler(64_999), false);
    assert.equal(throttler(65_000), true);
    assert.deepEqual(patches, [{ lastActivityAt: 65_000 }]);
  });

  it("supports Linux polling monitor for git repos and non-git bounded 5,000-entry walks", async () => {
    assert.equal(computeLinuxPollIntervalMs(20 * 60_000), 30_000);
    assert.equal(computeLinuxPollIntervalMs(2_400), 800);

    // 1. Git repo Linux snapshot detects file changes and ignores excluded outDir.
    const sbGit = createRelaySandbox("relay-linux-git-");
    sandboxes.push(sbGit);
    sbGit.initGitRepo();
    const internalOut = path.join(sbGit.workDir, "out-internal");
    fs.mkdirSync(internalOut, { recursive: true });

    const snap1 = await captureLinuxGitActivitySnapshot(sbGit.workDir, [internalOut]);
    assert.equal(typeof snap1, "string");
    fs.writeFileSync(path.join(internalOut, "noise.log"), "ignored\n", "utf8");
    const snap2 = await captureLinuxGitActivitySnapshot(sbGit.workDir, [internalOut]);
    assert.equal(snap2, snap1, "excluded outDir changes must not alter Linux git snapshot");

    fs.writeFileSync(path.join(sbGit.workDir, "feature.js"), "export const x = 1;\n", "utf8");
    const snap3 = await captureLinuxGitActivitySnapshot(sbGit.workDir, [internalOut]);
    assert.notEqual(snap3, snap1, "workspace file creation must alter Linux git snapshot");

    // 2. Non-git bounded walk skips node_modules and returns null when exceeding maxEntries.
    const sbWalk = createRelaySandbox("relay-linux-walk-");
    sandboxes.push(sbWalk);
    fs.mkdirSync(path.join(sbWalk.workDir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(sbWalk.workDir, "node_modules", "pkg", "index.js"), "skip\n", "utf8");
    fs.writeFileSync(path.join(sbWalk.workDir, "app.js"), "v1\n", "utf8");

    const w1 = captureNonGitActivitySnapshot(sbWalk.workDir, [], 10);
    assert.equal(typeof w1, "string");
    fs.writeFileSync(path.join(sbWalk.workDir, "node_modules", "pkg", "extra.js"), "still skip\n", "utf8");
    const w2 = captureNonGitActivitySnapshot(sbWalk.workDir, [], 10);
    assert.equal(w2, w1, "node_modules churn must be skipped");

    fs.writeFileSync(path.join(sbWalk.workDir, "app.js"), "v2 longer\n", "utf8");
    const w3 = captureNonGitActivitySnapshot(sbWalk.workDir, [], 10);
    assert.notEqual(w3, w1);

    // Exceeding entry cap -> returns null -> Linux monitor marks unhealthy and disables stall kills.
    for (let i = 0; i < 6; i += 1) {
      fs.writeFileSync(path.join(sbWalk.workDir, `f-${i}.txt`), "x", "utf8");
    }
    assert.equal(captureNonGitActivitySnapshot(sbWalk.workDir, [], 3), null);

    let stalls = 0;
    let now = 5_000_000;
    const linuxWatchdog = createStallWatchdog({
      workdir: sbWalk.workDir,
      outDir: sbWalk.outDir,
      logPath: path.join(sbWalk.outDir, "worker.log"),
      stallMin: 1,
      onStall: () => { stalls += 1; },
      clock: () => now,
      platform: "linux",
      captureGit: async () => null,
      captureWalk: () => null,
      autoStart: false,
    });
    try {
      await linuxWatchdog.workspaceMonitor.pollNow();
      assert.equal(linuxWatchdog.workspaceMonitor.isHealthy(), false);
      for (let i = 0; i < 10; i += 1) {
        now += 10_000;
        linuxWatchdog.tick();
      }
      assert.equal(stalls, 0, "when neither git nor bounded walk works, stall ending must stay off");
    } finally {
      linuxWatchdog.stop();
    }

    // An edit after the last poll must be found by the check that runs before a stall is reported.
    let snapshot = "before";
    let lateStalls = 0;
    const lateEdit = createStallWatchdog({
      workdir: sbWalk.workDir,
      outDir: sbWalk.outDir,
      logPath: path.join(sbWalk.outDir, "worker.log"),
      stallMin: 1,
      onStall: () => { lateStalls += 1; },
      clock: () => now,
      platform: "linux",
      captureGit: async () => snapshot,
      autoStart: false,
    });
    const passOneSilentMinute = async () => {
      for (let i = 0; i < 6; i += 1) {
        now += 10_000;
        lateEdit.tick();
      }
      await lateEdit.workspaceMonitor.pollNow();
      await new Promise((resolve) => setImmediate(resolve));
    };
    try {
      await lateEdit.workspaceMonitor.pollNow();
      snapshot = "after";
      await passOneSilentMinute();
      assert.equal(lateStalls, 0, "a late edit must keep the worker alive");
      lateEdit.tick();
      await passOneSilentMinute();
      assert.equal(lateStalls, 1);
    } finally {
      lateEdit.stop();
    }
  });
});

describe("relay end-to-end activity keep-alive, stall watchdog, hard timeout, and tree termination", () => {
  it("keeps a worker alive when any single activity channel is active (stdout, stderr, log, or file)", async () => {
    const channels = [
      { name: "stdout", mode: "stdout-pulse" },
      { name: "stderr", mode: "stderr-pulse" },
      { name: "worker.log", mode: "log-pulse", logSteps: ["active model step\n"] },
      { name: "workspace file", mode: "file-pulse", needsPulseFile: true },
    ];

    // 0.03 min = 1800ms stall limit; each worker runs 3400ms pulsing one channel every 250ms.
    await Promise.all(
      channels.map(async (channel) => {
        const { sb, briefPath } = setupWatchdogSandbox(`relay-alive-${channel.mode}-`);
        const cfg = {
          mode: channel.mode,
          intervalMs: 250,
          durationMs: 3_400,
          ...(channel.logSteps ? { logSteps: channel.logSteps } : {}),
          ...(channel.needsPulseFile ? { pulseFile: path.join(sb.workDir, "src", "pulse.txt") } : {}),
        };
        const res = await runRelayAsync(
          ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", sb.outDir, "--stall-min", "0.03"],
          { ...sb.env, WATCHDOG_WORKER_CONFIG: JSON.stringify(cfg) },
          sb,
        );
        assert.equal(res.code, 0, `${channel.name} should stay alive: ${res.stderr}`);
        const result = readResult(sb.outDir);
        assert.equal(result.status, "completed", channel.name);
        assert.equal(result.timeoutReason, null, channel.name);
      }),
    );
  });

  it("stalls heartbeat-only and ignored-dir churn without moving lastActivityAt, while active truncated logs survive", async () => {
    const stallCases = [
      {
        name: "heartbeat-only log",
        cfg: {
          mode: "log-pulse",
          logSteps: ["HB_FETCH id=1\n", "HB_TOKEN expiry=2027\n"],
          intervalMs: 180,
          durationMs: 30_000,
        },
      },
      {
        name: "truncated log rewritten with heartbeats",
        cfg: {
          mode: "log-pulse",
          initialLogText: "HB_FETCH init\n".repeat(12),
          logSteps: [{ truncate: true, text: "HB_TOKEN expiry=2027\n" }, "HB_FETCH id=2\n"],
          intervalMs: 200,
          durationMs: 30_000,
        },
      },
      {
        name: "writes only under .git",
        withGit: true,
        cfg: {
          mode: "file-pulse",
          target: "git",
          intervalMs: 150,
          durationMs: 30_000,
        },
      },
      {
        name: "writes only under outDir inside workdir",
        cfg: {
          mode: "file-pulse",
          target: "outDir",
          intervalMs: 150,
          durationMs: 30_000,
        },
      },
    ];

    const aliveTruncated = (async () => {
      const { sb, briefPath } = setupWatchdogSandbox("relay-trunc-alive-");
      const cfg = {
        mode: "log-pulse",
        initialLogText: "HB_FETCH init\n".repeat(20),
        logSteps: [
          { truncate: true, text: "HB_FETCH a\nactive progress 1\n" },
          { truncate: true, text: "active progress 2\n" },
        ],
        intervalMs: 280,
        durationMs: 3_200,
      };
      const res = await runRelayAsync(
        ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", sb.outDir, "--stall-min", "0.03"],
        { ...sb.env, WATCHDOG_WORKER_CONFIG: JSON.stringify(cfg) },
        sb,
      );
      assert.equal(res.code, 0, `active truncated log must survive: ${res.stderr}`);
      assert.equal(readResult(sb.outDir).status, "completed");
    })();

    const stallChecks = stallCases.map(async (tc) => {
      const { sb, briefPath } = setupWatchdogSandbox("relay-hb-stall-", { withGit: Boolean(tc.withGit) });
      const effectiveOutDir = tc.cfg.target === "outDir" ? path.join(sb.workDir, "relay-out") : sb.outDir;
      const cfg = { ...tc.cfg };
      if (cfg.target === "git") {
        cfg.pulseFile = path.join(sb.workDir, ".git", "ignored-churn.tmp");
      } else if (cfg.target === "outDir") {
        cfg.pulseFile = path.join(effectiveOutDir, "ignored-out-churn.tmp");
      }
      const res = await runRelayAsync(
        ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", effectiveOutDir, "--stall-min", "0.025"],
        { ...sb.env, WATCHDOG_WORKER_CONFIG: JSON.stringify(cfg) },
        sb,
      );
      assert.equal(res.code, 3, `${tc.name} must exit 3 on stall`);
      const result = readResult(effectiveOutDir);
      assert.equal(result.status, "timeout", tc.name);
      assert.equal(result.timeoutReason, "stall", tc.name);

      const [{ record }] = readRunRecords(sb.env);
      assert.equal(record.status, "timeout", tc.name);
      assert.equal(record.timeoutReason, "stall", tc.name);
      assert.equal(record.lastActivityAt, record.startedAt, `${tc.name} must not move lastActivityAt`);
    });

    await Promise.all([aliveTruncated, ...stallChecks]);
  });

  it("ends full process trees including SIGTERM-ignoring children on stall and --timeout, while --stall-min 0 disables stall", async () => {
    const runStallKill = (async () => {
      const { sb, briefPath } = setupWatchdogSandbox("relay-tree-stall-");
      const pidsFile = path.join(sb.root, "stall-pids.json");
      const cfg = {
        mode: "silent",
        durationMs: 60_000,
        ignoreSigterm: true,
        spawnChild: { count: 1, delayMs: 60_000, ignoreSigterm: true },
        pidsFile,
      };
      const res = await runRelayAsync(
        ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", sb.outDir, "--stall-min", "0.025"],
        { ...sb.env, WATCHDOG_WORKER_CONFIG: JSON.stringify(cfg) },
        sb,
      );
      assert.equal(res.code, 3, `stall kill must exit 3: ${res.stderr}`);
      const result = readResult(sb.outDir);
      assert.equal(result.status, "timeout");
      assert.equal(result.timeoutReason, "stall");

      const pids = JSON.parse(fs.readFileSync(pidsFile, "utf8"));
      sb.trackPid(pids.pid);
      for (const cpid of pids.childPids) sb.trackPid(cpid);

      await waitFor(
        () => !isPidAlive(pids.pid) && pids.childPids.every((cpid) => !isPidAlive(cpid)),
        5_000,
      );
      assert.equal(isPidAlive(pids.pid), false, "SIGTERM-ignoring worker must be dead");
      assert.equal(isPidAlive(pids.childPids[0]), false, "SIGTERM-ignoring child must be dead");
    })();

    const runHardTimeout = (async () => {
      const { sb, briefPath } = setupWatchdogSandbox("relay-tree-limit-");
      const pidsFile = path.join(sb.root, "limit-pids.json");
      const cfg = {
        mode: "stdout-pulse",
        intervalMs: 120,
        durationMs: 60_000,
        ignoreSigterm: true,
        // holdPipes also puts the child into its own process group, as agent tools do.
        spawnChild: { count: 1, delayMs: 60_000, ignoreSigterm: true, holdPipes: true },
        pidsFile,
      };
      const res = await runRelayAsync(
        [
          "--brief",
          briefPath,
          "--cd",
          sb.workDir,
          "--out-dir",
          sb.outDir,
          "--timeout",
          "1s",
          "--stall-min",
          "0",
        ],
        { ...sb.env, WATCHDOG_WORKER_CONFIG: JSON.stringify(cfg) },
        sb,
      );
      assert.equal(res.code, 3, `hard timeout must exit 3: ${res.stderr}`);
      const result = readResult(sb.outDir);
      assert.equal(result.status, "timeout");
      assert.equal(result.timeoutReason, "limit");

      const [{ record }] = readRunRecords(sb.env);
      assert.equal(record.status, "timeout");
      assert.equal(record.timeoutReason, "limit");
      assert.equal(record.hardTimeoutMs, 1_000);

      const pids = JSON.parse(fs.readFileSync(pidsFile, "utf8"));
      sb.trackPid(pids.pid);
      for (const cpid of pids.childPids) sb.trackPid(cpid);

      await waitFor(
        () => !isPidAlive(pids.pid) && pids.childPids.every((cpid) => !isPidAlive(cpid)),
        5_000,
      );
      assert.equal(isPidAlive(pids.pid), false, "worker must be dead after --timeout");
      assert.equal(isPidAlive(pids.childPids[0]), false, "child must be dead after --timeout");
    })();

    const runStallDisabled = (async () => {
      const { sb, briefPath } = setupWatchdogSandbox("relay-stall-off-");
      const cfg = {
        mode: "silent",
        durationMs: 900,
        finalStdout: "silent finish ok\n",
      };
      const res = await runRelayAsync(
        ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", sb.outDir, "--stall-min", "0"],
        { ...sb.env, WATCHDOG_WORKER_CONFIG: JSON.stringify(cfg) },
        sb,
      );
      assert.equal(res.code, 0, res.stderr);
      const result = readResult(sb.outDir);
      assert.equal(result.status, "completed");
      assert.equal(result.finalMessage, "silent finish ok");
    })();

    const runHeldPipe = (async () => {
      const { sb, briefPath } = setupWatchdogSandbox("relay-held-pipe-");
      const pidsFile = path.join(sb.root, "held-pids.json");
      const cfg = {
        exitImmediatelyWithPipeHolder: true,
        spawnChild: { count: 1, delayMs: 60_000, holdPipes: true },
        pidsFile,
      };
      const res = await runRelayAsync(
        ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", sb.outDir, "--read-only", "--stall-min", "0"],
        { ...sb.env, WATCHDOG_WORKER_CONFIG: JSON.stringify(cfg) },
        sb,
      );
      const [holderPid] = JSON.parse(fs.readFileSync(pidsFile, "utf8")).childPids;
      sb.trackPid(holderPid);
      assert.equal(isPidAlive(holderPid), true, "the relay must finish before the process holding its output does");
      assert.equal(res.code, 0, res.stderr);
      assert.match(res.stderr, /still holds its output open/);
    })();

    await Promise.all([runStallKill, runHardTimeout, runStallDisabled, runHeldPipe]);
  });
});
