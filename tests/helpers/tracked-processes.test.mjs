import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { afterEach, describe, it } from "node:test";

import { queryProcesses } from "../../lib/process-table.mjs";
import { createTrackedProcesses } from "./tracked-processes.mjs";

const spawnedChildren = [];

function spawnSleeper() {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  spawnedChildren.push(child);
  return child;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function waitForExit(child, timeoutMs = 3_000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

afterEach(async () => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await waitForExit(child, 2_000);
    }
  }
});

describe("tests/helpers/tracked-processes.mjs", () => {
  it("kills a live process tracked after it started using the real process table", async () => {
    const child = spawnSleeper();
    let processes = null;
    const tracked = createTrackedProcesses({
      query: async (options) => {
        processes = await queryProcesses(options);
        return processes;
      },
    });
    const trackedAt = Date.now();
    tracked.track(child.pid);

    await tracked.killAll();

    assert.ok(processes instanceof Map, "the process query must succeed");
    const startOffsetMs = processes.get(child.pid)?.createdAt - trackedAt;
    assert.equal(await waitForExit(child), true, `tracked live process must be killed (started ${startOffsetMs} ms after tracking)`);
    assert.equal(isPidAlive(child.pid), false);
  });

  it("spares a live process whose creation time is later than the tracked time", async () => {
    const child = spawnSleeper();
    const tracked = createTrackedProcesses({ now: () => Date.now() - 60_000 });
    tracked.track(child.pid);

    await tracked.killAll();
    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    assert.equal(isPidAlive(child.pid), true, "newer process on a reused PID must stay alive");
  });

  it("enforces exact win32 (0ms) and POSIX (2000ms) tolerance boundaries in one fresh query and empties the list", async () => {
    const baseTime = 1_800_000_000_000;
    const cases = [
      { platform: "win32", toleranceMs: 0 },
      { platform: "linux", toleranceMs: 2_000 },
      { platform: "darwin", toleranceMs: 2_000 },
    ];

    for (const { platform, toleranceMs } of cases) {
      const atBoundary = spawnSleeper();
      const pastBoundary = spawnSleeper();
      const queryCalls = [];

      const tracked = createTrackedProcesses({
        platform,
        now: () => baseTime,
        query: async (opts) => {
          queryCalls.push(opts);
          return new Map([
            [atBoundary.pid, { pid: atBoundary.pid, createdAt: baseTime + toleranceMs }],
            [pastBoundary.pid, { pid: pastBoundary.pid, createdAt: baseTime + toleranceMs + 1 }],
          ]);
        },
      });
      tracked.track(atBoundary.pid);
      tracked.track(pastBoundary.pid);

      await tracked.killAll();

      assert.deepEqual(queryCalls, [{ fresh: true }], `${platform}: must issue one fresh query for all live PIDs`);
      assert.equal(await waitForExit(atBoundary), true, `${platform}: createdAt == trackedAt + ${toleranceMs} must be killed`);
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(pastBoundary.exitCode, null, `${platform}: createdAt == trackedAt + ${toleranceMs + 1} must be spared`);
      assert.equal(isPidAlive(pastBoundary.pid), true, `${platform}: spared process must still be alive`);

      await tracked.killAll();
      assert.equal(queryCalls.length, 1, `${platform}: second killAll must not query after list was emptied`);
    }
  });

  it("skips querying with no error for empty lists, already exited PIDs, invalid PIDs, and own PID", async () => {
    let queryCalls = 0;
    const tracked = createTrackedProcesses({
      query: async () => {
        queryCalls += 1;
        return new Map();
      },
    });

    await tracked.killAll();
    assert.equal(queryCalls, 0);

    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true });
    for (const badPid of [exited.pid, null, undefined, 0, -1, 1.5, Number.NaN, "123", process.pid]) {
      tracked.track(badPid);
    }

    await tracked.killAll();
    assert.equal(queryCalls, 0);
  });

  it("kills nothing and empties the list when the query returns null or createdAt is missing or non-numeric", async () => {
    const child = spawnSleeper();
    const baseTime = 1_800_000_000_000;
    const responses = [
      { label: "null query result", map: null },
      { label: "missing pid entry", map: new Map() },
      { label: "null createdAt", map: new Map([[child.pid, { pid: child.pid, createdAt: null }]]) },
      { label: "undefined createdAt", map: new Map([[child.pid, { pid: child.pid }]]) },
      { label: "NaN createdAt", map: new Map([[child.pid, { pid: child.pid, createdAt: Number.NaN }]]) },
      { label: "Infinity createdAt", map: new Map([[child.pid, { pid: child.pid, createdAt: Number.POSITIVE_INFINITY }]]) },
      { label: "string createdAt", map: new Map([[child.pid, { pid: child.pid, createdAt: String(baseTime) }]]) },
    ];

    for (const { label, map } of responses) {
      let queryCalls = 0;
      const tracked = createTrackedProcesses({
        now: () => baseTime,
        query: async () => {
          queryCalls += 1;
          return map;
        },
      });
      tracked.track(child.pid);

      await tracked.killAll();
      await new Promise((resolve) => setTimeout(resolve, 40));

      assert.equal(queryCalls, 1, label);
      assert.equal(child.exitCode, null, `${label}: must not kill process`);
      assert.equal(isPidAlive(child.pid), true, `${label}: process must remain alive`);

      await tracked.killAll();
      assert.equal(queryCalls, 1, `${label}: must empty list even when nothing was killed`);
    }
  });
});
