import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const MOCK_WORKER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "mock-worker.mjs",
);
const tempDirs = [];
const spawnedPids = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-harness-mock-"));
  tempDirs.push(dir);
  return dir;
}

function killPidBestEffort(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

afterEach(() => {
  while (spawnedPids.length > 0) {
    killPidBestEffort(spawnedPids.pop());
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

async function waitForFile(filePath, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

describe("tests/fixtures/mock-worker.mjs shared fixture capabilities", () => {
  it("reads stdin, emits text/json/jsonl, writes logs, touches files, and exits with requested code", () => {
    const dir = makeTempDir();
    const logFile = path.join(dir, "worker.log");
    const touched = path.join(dir, "demo-app", "touched.txt");

    const jsonlRun = spawnSync(process.execPath, [MOCK_WORKER_PATH, "--log-file", logFile], {
      cwd: dir,
      input: "ship demo-app",
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        CLI_HARNESS_TEST: "1",
        MOCK_WORKER_MODE: "jsonl",
        MOCK_WORKER_READ_STDIN: "1",
        MOCK_WORKER_SESSION_ID: "ses_mock_9",
        MOCK_WORKER_TOUCH_FILES: JSON.stringify([touched]),
        MOCK_WORKER_EXIT_CODE: "3",
      },
    });
    assert.equal(jsonlRun.status, 3);
    const events = jsonlRun.stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(events[0].thread_id, "ses_mock_9");
    assert.match(events[1].part.text, /ship demo-app/);
    assert.equal(fs.existsSync(touched), true);
    assert.match(fs.readFileSync(logFile, "utf8"), /conversation=ses_mock_9/);

    const jsonRun = spawnSync(process.execPath, [MOCK_WORKER_PATH], {
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        CLI_HARNESS_TEST: "1",
        MOCK_WORKER_MODE: "json",
        MOCK_WORKER_SESSION_ID: "cl_mock_1",
      },
    });
    assert.equal(jsonRun.status, 0);
    assert.equal(JSON.parse(jsonRun.stdout).session_id, "cl_mock_1");
  });

  it("supports periodic output, silent mode, spawning a child, and ignoring SIGTERM", async () => {
    const dir = makeTempDir();

    const periodic = spawnSync(process.execPath, [MOCK_WORKER_PATH], {
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        CLI_HARNESS_TEST: "1",
        MOCK_WORKER_MODE: "periodic",
        MOCK_WORKER_PERIOD_MS: "15",
        MOCK_WORKER_PERIOD_COUNT: "3",
      },
    });
    assert.equal(periodic.status, 0);
    assert.equal(periodic.stdout.trim().split("\n").length, 3);

    const pidsFile = path.join(dir, "pids.json");
    const logFile = path.join(dir, "term.log");
    const child = spawn(process.execPath, [MOCK_WORKER_PATH, "--log-file", logFile], {
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        CLI_HARNESS_TEST: "1",
        MOCK_WORKER_MODE: "silent",
        MOCK_WORKER_DELAY_MS: "30000",
        MOCK_WORKER_SPAWN_CHILD: JSON.stringify({ count: 1, delayMs: 30_000 }),
        MOCK_WORKER_IGNORE_SIGTERM: "1",
        MOCK_WORKER_PIDS_FILE: pidsFile,
      },
    });
    spawnedPids.push(child.pid);

    await waitForFile(pidsFile);
    const info = JSON.parse(fs.readFileSync(pidsFile, "utf8"));
    assert.equal(info.pid, child.pid);
    assert.equal(info.childPids.length, 1);
    spawnedPids.push(info.childPids[0]);

    if (process.platform !== "win32") {
      child.kill("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(child.exitCode, null, "mock worker configured with ignoreSigterm must survive SIGTERM");
    }

    killPidBestEffort(info.childPids[0]);
    killPidBestEffort(child.pid);
  });
});
