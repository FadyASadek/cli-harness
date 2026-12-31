import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { writeFileAtomic } from "../../lib/json-store.mjs";
import { harnessPaths } from "../../lib/paths.mjs";
import { currentHostId, queryProcesses } from "../../lib/process-table.mjs";
import {
  createRun,
  listRuns,
  pruneRuns,
  sweepRuns,
} from "../../lib/run-records.mjs";

const MOCK_WORKER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "mock-worker.mjs",
);
const tempDirs = [];
const spawnedPids = [];

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-harness-runs-"));
  tempDirs.push(root);
  return {
    root,
    env: {
      CLI_HARNESS_TEST: "1",
      CLI_HARNESS_HOME: path.join(root, ".cli-harness"),
      CLI_HARNESS_USER_HOME: root,
    },
  };
}

function makeProcMap(entries) {
  const map = new Map();
  for (const entry of entries) {
    map.set(entry.pid, {
      parentPid: 1,
      pgid: null,
      name: "worker",
      startId: entry.createdAt ?? 1_700_000_000_000,
      createdAt: entry.createdAt ?? 1_700_000_000_000,
      commandLine: null,
      workingSet: 4096,
      ...entry,
    });
  }
  return map;
}

function readDiskRecord(env, runId) {
  return JSON.parse(fs.readFileSync(path.join(harnessPaths(env).runs, `${runId}.json`), "utf8"));
}

function killPidBestEffort(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function waitFor(fn, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error("Timed out waiting for condition");
}

afterEach(() => {
  while (spawnedPids.length > 0) {
    killPidBestEffort(spawnedPids.pop());
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("lib/run-records.mjs persistence and safety", () => {
  it("persists cli-harness.run.v1 lifecycle atomically, strips brief/unknown fields, and rejects bad runIds", () => {
    const { root, env } = makeTempEnv();
    const secretBrief = "SECRET_BRIEF_MUST_NEVER_PERSIST";
    const handle = createRun(
      {
        orchestrator: "codex",
        sessionId: "ses-acme-1",
        workerId: "opencode",
        tier: "standard",
        model: "opencode/glm-5.3-flash-free#max",
        titleEn: "Refactor checkout",
        titleAr: "إعادة هيكلة السلة",
        cwd: path.join(root, "acme-shop"),
        branch: "feat/checkout",
        outDir: path.join(root, "out-1"),
        relayPid: 1001,
        relayStartId: 5000,
        relayCreatedAt: 1_700_000_000_000,
        startedAt: 1_700_000_000_000,
        brief: secretBrief,
        prompt: secretBrief,
        unknownJunk: secretBrief,
      },
      env,
    );

    const recordPath = path.join(harnessPaths(env).runs, `${handle.runId}.json`);
    const raw = fs.readFileSync(recordPath, "utf8");
    assert.equal(raw.includes(secretBrief), false);
    const created = JSON.parse(raw);
    assert.equal(created.schema, "cli-harness.run.v1");
    assert.equal(created.hostId, currentHostId());
    assert.equal(created.status, "running");
    assert.equal(created.orchestrator, "codex");

    handle.update({ workerPid: 2001, workerStartId: 5100, workerName: "opencode", brief: secretBrief });
    assert.equal(readDiskRecord(env, handle.runId).workerPid, 2001);
    assert.equal(fs.readFileSync(recordPath, "utf8").includes(secretBrief), false);

    handle.finish({ status: "completed", exitCode: 0, finishedAt: 1_700_000_030_000 });
    const done = readDiskRecord(env, handle.runId);
    assert.equal(done.status, "completed");
    assert.equal(done.finishedAt, 1_700_000_030_000);

    for (const badId of ["../escape", "sub/run", "a..b", "bad.", ".", "..", "", "has space"]) {
      assert.throws(() => createRun({ runId: badId }, env), RangeError);
    }

    assert.throws(
      () =>
        createRun(
          { runId: "real-home-refused" },
          { CLI_HARNESS_TEST: "1", CLI_HARNESS_HOME: path.join(os.userInfo().homedir, ".cli-harness-refuse") },
        ),
      (err) => err?.code === "ERR_TEST_GUARD_REAL_HOME",
    );
  });

  it("listRuns returns [] when missing, skips corrupt/foreign files, and protects cached finished records", () => {
    const { env } = makeTempEnv();
    assert.deepEqual(listRuns(env), []);

    const runsDir = harnessPaths(env).runs;
    writeFileAtomic(path.join(runsDir, "corrupt.json"), "{broken", { env });
    writeFileAtomic(
      path.join(runsDir, "wrong-schema.json"),
      JSON.stringify({ schema: "other.v1", runId: "wrong-schema", status: "running" }),
      { env },
    );
    writeFileAtomic(
      path.join(runsDir, "mismatch.json"),
      JSON.stringify({ schema: "cli-harness.run.v1", runId: "other", status: "running" }),
      { env },
    );

    const r1 = createRun({ runId: "run-2", startedAt: 2000 }, env);
    const r2 = createRun({ runId: "run-1", startedAt: 1000 }, env);
    r2.finish({ status: "completed", exitCode: 0, finishedAt: 1500 });

    const listed = listRuns(env);
    assert.deepEqual(
      listed.map((r) => r.runId),
      ["run-1", "run-2"],
    );
    listed[0].titleEn = "mutated";
    assert.equal(listRuns(env)[0].titleEn, null);

    r1.update({ lastActivityAt: 2500 });
    assert.equal(listRuns(env).find((r) => r.runId === "run-2").lastActivityAt, 2500);
  });

  it("listRuns and pruneRuns never open auth.json, .key, or credential files", (t) => {
    const { env } = makeTempEnv();
    const runsDir = harnessPaths(env).runs;
    const secretFiles = [
      path.join(runsDir, "auth.json"),
      path.join(runsDir, "credentials.json"),
      path.join(runsDir, ".credentials.json"),
      path.join(runsDir, "api.key"),
    ];
    for (const secretPath of secretFiles) {
      writeFileAtomic(secretPath, '{"secret":"do-not-read"}\n', { env });
    }
    createRun({ runId: "run-clean", startedAt: 1000 }, env);

    const readPaths = [];
    t.mock.method(fs, "readFileSync", ((orig) => function (...args) {
      readPaths.push(String(args[0]));
      return orig.apply(this, args);
    })(fs.readFileSync));

    assert.deepEqual(listRuns(env).map((r) => r.runId), ["run-clean"]);
    pruneRuns({ env, now: 1_000_000_000_000 });
    for (const touched of readPaths) {
      const base = path.basename(touched).toLowerCase();
      assert.equal(base === "auth.json" || base.endsWith(".key") || base.includes("credential"), false, `read sensitive file: ${touched}`);
    }
  });
});

describe("lib/run-records.mjs sweepRuns adversarial rules", () => {
  it("never alters or kills records belonging to a foreign hostId", async () => {
    const { env } = makeTempEnv();
    const baseTime = 1_700_000_000_000;
    const handle = createRun(
      {
        runId: "foreign-host-run",
        hostId: "linux:other-machine:boot-999:pid:[1234]",
        relayPid: 1001,
        relayStartId: baseTime,
        workerPid: 2001,
        workerStartId: baseTime + 100,
        startedAt: baseTime,
      },
      env,
    );

    const killed = [];
    const res1 = await sweepRuns({
      env,
      query: async () => makeProcMap([{ pid: 2001, startId: baseTime + 100, createdAt: baseTime + 100 }]),
      terminate: (pid) => killed.push(pid),
      now: baseTime + 10_000,
      confirmMs: 1_000,
    });
    const res2 = await sweepRuns({
      env,
      query: async () => makeProcMap([]),
      terminate: (pid) => killed.push(pid),
      now: baseTime + 20_000,
      confirmMs: 1_000,
    });

    assert.deepEqual(res1, { ended: 0, exited: 0, refused: 0 });
    assert.deepEqual(res2, { ended: 0, exited: 0, refused: 0 });
    assert.deepEqual(killed, []);
    const disk = readDiskRecord(env, handle.runId);
    assert.equal(disk.status, "running");
    assert.equal(disk.relayMissingSince, null);
  });

  it("never marks a renamed worker exited; handles relay alive vs dead vs query failed", async () => {
    const { env } = makeTempEnv();
    const baseTime = 1_700_000_000_000;
    const handle = createRun(
      {
        runId: "renamed-worker-run",
        relayPid: 1001,
        relayStartId: 4000,
        workerPid: 2001,
        workerStartId: 4100,
        workerName: "original-worker",
        startedAt: baseTime,
        relayMissingSince: baseTime + 1000,
      },
      env,
    );

    // 1. Query failed (null): leaves record completely untouched.
    const failedQuery = await sweepRuns({
      env,
      query: async () => null,
      terminate: () => assert.fail("must not terminate on failed query"),
      now: baseTime + 20_000,
      confirmMs: 5_000,
    });
    assert.deepEqual(failedQuery, { ended: 0, exited: 0, refused: 0 });
    assert.equal(readDiskRecord(env, handle.runId).relayMissingSince, baseTime + 1000);

    // 2. Relay alive + worker renamed: clears relayMissingSince and keeps running.
    const aliveProcs = makeProcMap([
      { pid: 1001, startId: 4000, name: "renamed-relay" },
      { pid: 2001, startId: 4100, name: "totally-renamed-worker" },
    ]);
    const aliveRes = await sweepRuns({
      env,
      query: async () => new Map(aliveProcs),
      terminate: () => assert.fail("must not terminate while relay is alive"),
      now: baseTime + 25_000,
      confirmMs: 5_000,
    });
    assert.deepEqual(aliveRes, { ended: 0, exited: 0, refused: 0 });
    assert.equal(readDiskRecord(env, handle.runId).status, "running");
    assert.equal(readDiskRecord(env, handle.runId).relayMissingSince, null);

    // 3. Relay dead + worker renamed: Check 1 records relayMissingSince (NOT marked exited!).
    const deadRelayProcs = makeProcMap([
      { pid: 2001, startId: 4100, name: "totally-renamed-worker" },
    ]);
    const killed = [];
    const check1 = await sweepRuns({
      env,
      query: async () => new Map(deadRelayProcs),
      terminate: (pid) => {
        killed.push(pid);
        deadRelayProcs.delete(pid);
      },
      now: baseTime + 30_000,
      confirmMs: 5_000,
      platform: "linux",
    });
    assert.deepEqual(check1, { ended: 0, exited: 0, refused: 0 });
    assert.deepEqual(killed, []);
    const afterCheck1 = readDiskRecord(env, handle.runId);
    assert.equal(afterCheck1.status, "running");
    assert.equal(afterCheck1.relayMissingSince, baseTime + 30_000);

    // 4. Too soon (4999ms < 5000ms): does not kill.
    const tooSoon = await sweepRuns({
      env,
      query: async () => new Map(deadRelayProcs),
      terminate: (pid) => killed.push(pid),
      now: baseTime + 34_999,
      confirmMs: 5_000,
      platform: "linux",
    });
    assert.deepEqual(tooSoon, { ended: 0, exited: 0, refused: 0 });
    assert.deepEqual(killed, []);

    // 5. Gap > 90s (sleep): resets relayMissingSince without killing.
    const afterSleep = baseTime + 34_999 + 90_001;
    const sleepReset = await sweepRuns({
      env,
      query: async () => new Map(deadRelayProcs),
      terminate: (pid) => killed.push(pid),
      now: afterSleep,
      confirmMs: 5_000,
      maxGapMs: 90_000,
      platform: "linux",
    });
    assert.deepEqual(sleepReset, { ended: 0, exited: 0, refused: 0 });
    assert.equal(readDiskRecord(env, handle.runId).relayMissingSince, afterSleep);

    // 6. Confirmed at exact 90_000ms boundary: ends renamed worker and marks orphan_ended.
    const check2 = await sweepRuns({
      env,
      query: async () => new Map(deadRelayProcs),
      terminate: (pid) => {
        killed.push(pid);
        deadRelayProcs.delete(pid);
      },
      now: afterSleep + 90_000,
      confirmMs: 5_000,
      maxGapMs: 90_000,
      platform: "linux",
    });
    assert.deepEqual(check2, { ended: 1, exited: 0, refused: 0 });
    assert.deepEqual(killed, [2001]);
    assert.equal(readDiskRecord(env, handle.runId).status, "orphan_ended");
  });

  it("refuses kill on 1-second system (macOS) when PID is reused in the same second without proof", async () => {
    const { root, env } = makeTempEnv();
    const sameSecond = Date.UTC(2026, 11, 30, 10, 0, 0);
    const handle = createRun(
      {
        runId: "same-sec-reuse",
        relayPid: 1001,
        relayStartId: sameSecond - 1000,
        workerPid: 4242,
        workerStartId: sameSecond,
        outDir: path.join(root, "out-1"),
        startedAt: sameSecond,
      },
      env,
    );

    // Unrelated process occupies PID 4242 in the same second (pgid != 4242, unrelated commandLine).
    const reusedProcs = makeProcMap([
      {
        pid: 4242,
        parentPid: 1,
        pgid: 1,
        name: "other-app",
        startId: sameSecond,
        createdAt: sameSecond,
        commandLine: "other-app --serve",
      },
    ]);
    const killed = [];

    await sweepRuns({
      env,
      query: async () => new Map(reusedProcs),
      terminate: (pid) => killed.push(pid),
      now: sameSecond + 10_000,
      confirmMs: 5_000,
      platform: "darwin",
    });
    const res = await sweepRuns({
      env,
      query: async () => new Map(reusedProcs),
      terminate: (pid) => killed.push(pid),
      now: sameSecond + 16_000,
      confirmMs: 5_000,
      platform: "darwin",
    });

    assert.deepEqual(res, { ended: 0, exited: 0, refused: 1 });
    assert.deepEqual(killed, []);
    const disk = readDiskRecord(env, handle.runId);
    assert.equal(disk.status, "running");
    assert.equal(disk.terminateRefused, true);
  });

  it("coordinates two concurrent sweepers on the same orphan so it is terminated exactly once", async () => {
    const { env } = makeTempEnv();
    const baseTime = 1_700_000_000_000;
    const handle = createRun(
      {
        runId: "concurrent-orphan",
        relayPid: 1001,
        relayStartId: baseTime,
        workerPid: 2001,
        workerStartId: baseTime + 100,
        startedAt: baseTime,
      },
      env,
    );

    const procs = makeProcMap([
      { pid: 2001, parentPid: 1001, startId: baseTime + 100, createdAt: baseTime + 100 },
    ]);
    const killed = [];
    const slowTerminate = async (pid) => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      killed.push(pid);
      procs.delete(pid);
    };

    await sweepRuns({
      env,
      query: async () => new Map(procs),
      terminate: slowTerminate,
      now: baseTime + 10_000,
      confirmMs: 1_000,
      platform: "linux",
    });

    const [outcomeA, outcomeB] = await Promise.all([
      sweepRuns({
        env,
        query: async () => new Map(procs),
        terminate: slowTerminate,
        now: baseTime + 12_000,
        confirmMs: 1_000,
        platform: "linux",
      }),
      sweepRuns({
        env,
        query: async () => new Map(procs),
        terminate: slowTerminate,
        now: baseTime + 12_000,
        confirmMs: 1_000,
        platform: "linux",
      }),
    ]);

    assert.equal(outcomeA.ended + outcomeB.ended, 1);
    assert.equal(outcomeA.exited + outcomeB.exited, 0);
    assert.equal(outcomeA.refused + outcomeB.refused, 0);
    assert.deepEqual(killed, [2001]);
    assert.equal(readDiskRecord(env, handle.runId).status, "orphan_ended");
  });

  it("handles late descendants, concurrent finish, pre/post query failures, terminateRefused retry, and lock ownership", async () => {
    const baseTime = 1_700_000_000_000;

    // 1. Late descendant spawned as root dies is cleaned up, while child of reused PID occupant is skipped.
    const { env: env1 } = makeTempEnv();
    const h1 = createRun(
      {
        runId: "late-descendant",
        relayPid: 1001,
        relayStartId: baseTime,
        workerPid: 2001,
        workerStartId: baseTime + 100,
        startedAt: baseTime,
        relayMissingSince: baseTime + 5_000,
      },
      env1,
    );
    const procs1 = makeProcMap([
      { pid: 2001, parentPid: 1001, pgid: 2001, startId: baseTime + 100, createdAt: baseTime + 100 },
    ]);
    const killed1 = [];
    const lateRes = await sweepRuns({
      env: env1,
      query: async () => new Map(procs1),
      terminate: (pid) => {
        killed1.push(pid);
        procs1.delete(pid);
        if (pid === 2001) {
          procs1.set(2004, {
            pid: 2004,
            parentPid: 2001,
            pgid: 2001,
            name: "late-helper",
            startId: baseTime + 200,
            createdAt: baseTime + 200,
            commandLine: null,
            workingSet: 1024,
          });
          // Simulate PID 2001 immediately reused at baseTime + 300 and spawning 2005 at baseTime + 350.
          procs1.set(2001, {
            pid: 2001,
            parentPid: 1,
            pgid: 1,
            name: "new-occupant",
            startId: baseTime + 300,
            createdAt: baseTime + 300,
            commandLine: null,
            workingSet: 1024,
          });
          procs1.set(2005, {
            pid: 2005,
            parentPid: 2001,
            pgid: 1,
            name: "new-occupant-child",
            startId: baseTime + 350,
            createdAt: baseTime + 350,
            commandLine: null,
            workingSet: 1024,
          });
        }
      },
      now: baseTime + 12_000,
      confirmMs: 1_000,
      platform: "darwin",
    });
    assert.deepEqual(lateRes, { ended: 1, exited: 0, refused: 0 });
    assert.deepEqual(killed1, [2001, 2004]);
    assert.equal(procs1.has(2001), true);
    assert.equal(procs1.has(2005), true);
    assert.equal(readDiskRecord(env1, h1.runId).status, "orphan_ended");

    // 2. Concurrent finish right before pre-kill check prevents kill and preserves completed status.
    const { env: env2 } = makeTempEnv();
    const h2 = createRun(
      {
        runId: "race-finish",
        relayPid: 1001,
        relayStartId: baseTime,
        workerPid: 2001,
        workerStartId: baseTime + 100,
        startedAt: baseTime,
        relayMissingSince: baseTime + 5_000,
      },
      env2,
    );
    let qCalls = 0;
    const raceRes = await sweepRuns({
      env: env2,
      query: async () => {
        qCalls += 1;
        if (qCalls === 2) h2.finish({ status: "completed", exitCode: 0, finishedAt: baseTime + 11_000 });
        return makeProcMap([{ pid: 2001, startId: baseTime + 100 }]);
      },
      terminate: () => assert.fail("must not terminate finished run"),
      now: baseTime + 12_000,
      confirmMs: 1_000,
      platform: "linux",
    });
    assert.deepEqual(raceRes, { ended: 0, exited: 0, refused: 0 });
    assert.equal(readDiskRecord(env2, h2.runId).status, "completed");

    // 3. Pre-kill null skips kill; post-kill null leaves status running; refusal skips default sweep & retries on retryRefused.
    const { env: env3 } = makeTempEnv();
    const h3 = createRun(
      {
        runId: "refusal-and-nulls",
        relayPid: 1001,
        relayStartId: baseTime,
        workerPid: 2001,
        workerStartId: baseTime + 100,
        startedAt: baseTime,
        relayMissingSince: baseTime + 5_000,
      },
      env3,
    );
    const procs3 = makeProcMap([{ pid: 2001, startId: baseTime + 100 }]);
    let callIdx = 0;
    const preNull = await sweepRuns({
      env: env3,
      query: async () => (++callIdx === 1 ? new Map(procs3) : null),
      terminate: () => assert.fail("must not kill when pre-kill query fails"),
      now: baseTime + 12_000,
      confirmMs: 1_000,
      platform: "linux",
    });
    assert.deepEqual(preNull, { ended: 0, exited: 0, refused: 0 });

    callIdx = 0;
    let postNullKilled = 0;
    const postNull = await sweepRuns({
      env: env3,
      query: async () => (++callIdx <= 2 ? new Map(procs3) : null),
      terminate: () => {
        postNullKilled += 1;
      },
      now: baseTime + 13_000,
      confirmMs: 1_000,
      platform: "linux",
    });
    assert.deepEqual(postNull, { ended: 0, exited: 0, refused: 0 });
    assert.equal(postNullKilled, 1);
    assert.equal(readDiskRecord(env3, h3.runId).status, "running");

    // Refusal sets terminateRefused, skipped by default, retried when retryRefused: true.
    let allowKill = false;
    const refused = await sweepRuns({
      env: env3,
      query: async () => new Map(procs3),
      terminate: (pid) => {
        if (allowKill) procs3.delete(pid);
        else throw new Error("EPERM");
      },
      now: baseTime + 14_000,
      confirmMs: 1_000,
      platform: "linux",
    });
    assert.deepEqual(refused, { ended: 0, exited: 0, refused: 1 });
    assert.equal(readDiskRecord(env3, h3.runId).terminateRefused, true);

    const skipped = await sweepRuns({
      env: env3,
      query: async () => new Map(procs3),
      terminate: () => assert.fail("must skip refused record without retryRefused"),
      now: baseTime + 15_000,
      confirmMs: 1_000,
      platform: "linux",
    });
    assert.deepEqual(skipped, { ended: 0, exited: 0, refused: 0 });

    const goneEnv = makeTempEnv().env;
    const gone = createRun({ startedAt: baseTime, relayPid: 910, relayStartId: 1, workerPid: 911, workerStartId: 2, terminateRefused: true }, goneEnv);
    await sweepRuns({ env: goneEnv, query: async () => new Map(), now: baseTime + 15_000, platform: "linux" });
    assert.equal(readDiskRecord(goneEnv, gone.runId).status, "exited", "a refused worker that ended by itself must not stay running");

    allowKill = true;
    const retried = await sweepRuns({
      env: env3,
      query: async () => new Map(procs3),
      terminate: (pid) => procs3.delete(pid),
      now: baseTime + 600_000,
      confirmMs: 1_000,
      retryRefused: true,
      platform: "linux",
    });
    assert.deepEqual(retried, { ended: 1, exited: 0, refused: 0 });
    assert.equal(readDiskRecord(env3, h3.runId).status, "orphan_ended");
    assert.equal(readDiskRecord(env3, h3.runId).terminateRefused, false);
  });

  it("handles real orphaned mock worker + child process end-to-end", async () => {
    const { root, env } = makeTempEnv();
    const pidsFile = path.join(root, "mock-pids.json");
    const outDir = path.join(root, "out-real");
    const runId = "real-orphan-run";

    const worker = spawn(process.execPath, [MOCK_WORKER_PATH], {
      stdio: "ignore",
      windowsHide: true,
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        CLI_HARNESS_TEST: "1",
        CLI_HARNESS_WORKER: "1",
        CLI_HARNESS_RUN_ID: runId,
        MOCK_WORKER_MODE: "silent",
        MOCK_WORKER_DELAY_MS: "60000",
        MOCK_WORKER_SPAWN_CHILD: JSON.stringify({ count: 1, delayMs: 60_000 }),
        MOCK_WORKER_IGNORE_SIGTERM: "1",
        MOCK_WORKER_PIDS_FILE: pidsFile,
      },
    });
    spawnedPids.push(worker.pid);

    const pidInfo = await waitFor(() =>
      fs.existsSync(pidsFile) ? JSON.parse(fs.readFileSync(pidsFile, "utf8")) : null,
    );
    const childPid = pidInfo.childPids[0];
    spawnedPids.push(childPid);

    const snapshot = await queryProcesses({ fresh: true });
    assert.ok(snapshot instanceof Map);
    const workerEntry = snapshot.get(worker.pid);
    assert.ok(workerEntry, "mock worker must appear in live process table");

    const deadRelay = spawnSync(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true });
    const now = Date.now();
    createRun(
      {
        runId,
        relayPid: deadRelay.pid,
        relayStartId: now - 5000,
        workerPid: worker.pid,
        workerStartId: workerEntry.startId,
        workerCreatedAt: workerEntry.createdAt,
        workerName: workerEntry.name,
        outDir,
        startedAt: now - 5000,
      },
      env,
    );

    const first = await sweepRuns({ env, confirmMs: 250 });
    assert.deepEqual(first, { ended: 0, exited: 0, refused: 0 });
    assert.equal(isPidAlive(worker.pid), true);
    assert.equal(isPidAlive(childPid), true);

    await new Promise((resolve) => setTimeout(resolve, 350));

    const second = await sweepRuns({ env, confirmMs: 250 });
    assert.deepEqual(second, { ended: 1, exited: 0, refused: 0 });

    await waitFor(() => !isPidAlive(worker.pid) && !isPidAlive(childPid), 5_000);
    assert.equal(isPidAlive(worker.pid), false);
    assert.equal(isPidAlive(childPid), false);
    assert.equal(readDiskRecord(env, runId).status, "orphan_ended");
  });
});

describe("lib/run-records.mjs records without a start ID", () => {
  const baseTime = 1_800_000_000_000;
  const relayGone = { relayPid: 1001, relayCreatedAt: baseTime, workerPid: 2001, workerCreatedAt: baseTime + 100, startedAt: baseTime };
  const cases = [
    { label: "live worker is refused, never ended or marked exited", createdAt: baseTime + 1_100, status: "running", refused: true },
    { label: "reused worker PID counts as gone", createdAt: baseTime + 2_101, status: "exited", refused: false },
  ];
  for (const scenario of cases) {
    it(scenario.label, async () => {
      const { env } = makeTempEnv();
      createRun({ runId: "timestamps-only", ...relayGone }, env);
      const killed = [];
      const query = async () => makeProcMap([{ pid: 2001, startId: 777, createdAt: scenario.createdAt }]);
      const sweepAt = (now) => sweepRuns({ env, query, terminate: async (pid) => killed.push(pid), now });

      await sweepAt(baseTime + 10_000);
      await sweepAt(baseTime + 16_000);

      const record = readDiskRecord(env, "timestamps-only");
      assert.equal(record.status, scenario.status);
      assert.equal(record.terminateRefused, scenario.refused);
      assert.deepEqual(killed, []);
    });
  }
});

describe("lib/run-records.mjs kill settling", () => {
  const baseTime = 1_800_000_000_000;
  const missingSince = baseTime + 5_000;
  const sweepNow = baseTime + 12_000;
  const relayPid = 51_001;
  const workerPid = 52_001;
  const lateChildPid = 52_004;
  const workerStartId = baseTime + 100;
  const worker = {
    pid: workerPid,
    parentPid: relayPid,
    startId: workerStartId,
    createdAt: workerStartId,
  };
  const reusedOccupant = {
    pid: workerPid,
    parentPid: 1,
    name: "unrelated-service",
    startId: workerStartId + 500,
    createdAt: workerStartId + 500,
  };

  async function runSettlingSweep({ runId, postKillMap }) {
    const { env } = makeTempEnv();
    createRun(
      {
        runId,
        relayPid,
        relayStartId: baseTime,
        workerPid,
        workerStartId,
        startedAt: baseTime,
        relayMissingSince: missingSince,
      },
      env,
    );

    const killed = [];
    const terminated = new Set();
    let postKillStep = 0;

    const startedAt = performance.now();
    const result = await sweepRuns({
      env,
      query: async () => {
        if (!terminated.has(workerPid)) return makeProcMap([worker]);
        postKillStep += 1;
        return postKillMap(postKillStep, terminated);
      },
      terminate: async (pid) => {
        killed.push(pid);
        terminated.add(pid);
      },
      now: sweepNow,
      confirmMs: 1_000,
      platform: "linux",
      readEnviron: () => null,
    });
    const elapsedMs = performance.now() - startedAt;

    return { result, disk: readDiskRecord(env, runId), killed, elapsedMs };
  }

  const snapshotScenarios = [
    {
      label: "ends the orphan once a dying worker disappears after several post-kill queries",
      runId: "settle-disappears",
      snapshots: [[worker], [worker], [worker], []],
      expectedResult: { ended: 1, exited: 0, refused: 0 },
      expectedStatus: "orphan_ended",
      expectedRefused: false,
      expectedFinishedAt: sweepNow,
      expectedMissingSince: null,
    },
    {
      label: "leaves the run running without refusal when a post-kill query returns null during settling",
      runId: "settle-query-null",
      snapshots: [[worker], null],
      expectedResult: { ended: 0, exited: 0, refused: 0 },
      expectedStatus: "running",
      expectedRefused: false,
      expectedFinishedAt: null,
      expectedMissingSince: missingSince,
    },
    {
      label: "treats PID reuse with a different startId during settling as ended without terminating the new occupant",
      runId: "settle-pid-reused",
      snapshots: [[worker], [worker], [reusedOccupant]],
      expectedResult: { ended: 1, exited: 0, refused: 0 },
      expectedStatus: "orphan_ended",
      expectedRefused: false,
      expectedFinishedAt: sweepNow,
      expectedMissingSince: null,
    },
  ];

  for (const scenario of snapshotScenarios) {
    it(scenario.label, async () => {
      const { result, disk, killed } = await runSettlingSweep({
        runId: scenario.runId,
        postKillMap: (step) => {
          const snapshot = scenario.snapshots[Math.min(step - 1, scenario.snapshots.length - 1)];
          return snapshot === null ? null : makeProcMap(snapshot);
        },
      });

      assert.deepEqual(result, scenario.expectedResult);
      assert.equal(disk.status, scenario.expectedStatus);
      assert.equal(disk.terminateRefused, scenario.expectedRefused);
      assert.equal(disk.finishedAt, scenario.expectedFinishedAt);
      assert.equal(disk.relayMissingSince, scenario.expectedMissingSince);
      assert.deepEqual(killed, [workerPid]);
    });
  }

  it("terminates a late child seen while the dying worker is still listed before reparenting to PID 1", async () => {
    const lateChild = {
      pid: lateChildPid,
      parentPid: workerPid,
      name: "late-helper",
      startId: workerStartId + 100,
      createdAt: workerStartId + 100,
    };

    const { result, disk, killed } = await runSettlingSweep({
      runId: "settle-late-child",
      postKillMap: (step, terminated) => {
        if (step === 1) return makeProcMap([worker]);
        if (step === 2) return makeProcMap([worker, lateChild]);
        return terminated.has(lateChildPid) ? makeProcMap([]) : makeProcMap([{ ...lateChild, parentPid: 1 }]);
      },
    });

    assert.deepEqual(result, { ended: 1, exited: 0, refused: 0 });
    assert.equal(disk.status, "orphan_ended");
    assert.equal(disk.terminateRefused, false);
    assert.equal(disk.finishedAt, sweepNow);
    assert.equal(disk.relayMissingSince, null);
    assert.deepEqual(killed, [workerPid, lateChildPid]);
  });

  it("spares a process whose parent reused the PID of a target that already ended", async () => {
    const lateChild = { pid: lateChildPid, parentPid: workerPid, startId: workerStartId + 100 };
    const unrelated = { pid: 52_009, parentPid: workerPid, name: "unrelated-service", startId: workerStartId + 900 };
    const snapshots = [[worker, lateChild], [lateChild], [lateChild, unrelated], [unrelated]];

    const { result, disk, killed } = await runSettlingSweep({
      runId: "settle-reused-parent",
      postKillMap: (step) => makeProcMap(snapshots[Math.min(step, snapshots.length) - 1]),
    });

    assert.deepEqual(result, { ended: 1, exited: 0, refused: 0 });
    assert.equal(disk.status, "orphan_ended");
    assert.deepEqual(killed, [workerPid, lateChildPid]);
  });

  it("ends a late child that a slow query reports only after the settle limit", async () => {
    const lateChild = { pid: lateChildPid, parentPid: workerPid, startId: workerStartId + 100 };

    const { result, disk, killed } = await runSettlingSweep({
      runId: "settle-slow-query",
      postKillMap: async (step) => {
        if (step === 1) return makeProcMap([worker]);
        await new Promise((resolve) => setTimeout(resolve, 2_100));
        return makeProcMap([lateChild]);
      },
    });

    assert.deepEqual(result, { ended: 0, exited: 0, refused: 1 });
    assert.equal(disk.terminateRefused, true);
    assert.deepEqual(killed, [workerPid, lateChildPid]);
  });

  it("marks terminateRefused in bounded time when a killed worker never disappears", async () => {
    const { result, disk, killed, elapsedMs } = await runSettlingSweep({
      runId: "settle-never-exits",
      postKillMap: () => makeProcMap([worker]),
    });

    assert.deepEqual(result, { ended: 0, exited: 0, refused: 1 });
    assert.equal(disk.status, "running");
    assert.equal(disk.terminateRefused, true);
    assert.equal(disk.finishedAt, null);
    assert.equal(disk.relayMissingSince, missingSince);
    assert.deepEqual(killed, [workerPid]);
    assert.ok(elapsedMs < 10_000, `expected sweep to settle within 10s, took ${Math.round(elapsedMs)}ms`);
  });
});

describe("lib/run-records.mjs pruneRuns", () => {
  it("removes a foreign host's running record only after 7 silent days", () => {
    const { env } = makeTempEnv();
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    const now = 1_800_000_000_000;
    const foreign = { hostId: "linux:other-host:previous-boot", startedAt: now - 2 * sevenDaysMs };
    createRun({ runId: "foreign-silent", ...foreign, lastActivityAt: now - sevenDaysMs }, env);
    createRun({ runId: "foreign-active", ...foreign, lastActivityAt: now - sevenDaysMs + 1 }, env);

    assert.deepEqual(pruneRuns({ env, now }).prunedIds, ["foreign-silent"]);
    assert.deepEqual(listRuns(env).map((record) => record.runId), ["foreign-active"]);
  });

  it("prunes finished records and artifact directories older than 7 days while keeping running and newer ones", () => {
    const { env } = makeTempEnv();
    const runsDir = harnessPaths(env).runs;
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    const now = 1_800_000_000_000;

    // 1. Finished exactly 7 days ago -> pruned along with its artifact dir.
    const oldDone = createRun({ runId: "old-done", startedAt: now - sevenDaysMs - 10_000 }, env);
    oldDone.finish({ status: "completed", exitCode: 0, finishedAt: now - sevenDaysMs });
    writeFileAtomic(path.join(runsDir, "old-done", "result.json"), "{}\n", { env });

    // 2. Finished 1ms under 7 days ago -> kept along with its artifact dir.
    const freshDone = createRun({ runId: "fresh-done", startedAt: now - sevenDaysMs }, env);
    freshDone.finish({ status: "completed", exitCode: 0, finishedAt: now - sevenDaysMs + 1 });
    writeFileAtomic(path.join(runsDir, "fresh-done", "result.json"), "{}\n", { env });

    // 3. Running record started 30 days ago -> NEVER pruned.
    createRun({ runId: "still-running", startedAt: now - 30 * 24 * 60 * 60 * 1000 }, env);
    writeFileAtomic(path.join(runsDir, "still-running", "stdout.log"), "active\n", { env });

    // 4. Orphan artifact directory older than 7 days -> pruned.
    const orphanDir = path.join(runsDir, "orphan-artifacts");
    writeFileAtomic(path.join(orphanDir, "stdout.log"), "stale\n", { env });
    const oldSec = (now - sevenDaysMs - 5_000) / 1000;
    fs.utimesSync(orphanDir, oldSec, oldSec);

    const summary = pruneRuns({ env, now });
    assert.equal(summary.prunedRecords, 1);
    assert.equal(summary.prunedDirs, 2);
    assert.deepEqual(summary.prunedIds, ["old-done"]);

    assert.equal(fs.existsSync(path.join(runsDir, "old-done.json")), false);
    assert.equal(fs.existsSync(path.join(runsDir, "old-done")), false);
    assert.equal(fs.existsSync(path.join(runsDir, "orphan-artifacts")), false);
    assert.equal(fs.existsSync(path.join(runsDir, "fresh-done.json")), true);
    assert.equal(fs.existsSync(path.join(runsDir, "fresh-done", "result.json")), true);
    assert.equal(fs.existsSync(path.join(runsDir, "still-running.json")), true);
    assert.equal(fs.existsSync(path.join(runsDir, "still-running", "stdout.log")), true);

    assert.throws(() => pruneRuns({ env, now, maxAgeMs: -1 }), RangeError);
  });
});
