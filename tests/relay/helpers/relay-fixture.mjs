import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_CONFIG } from "../../../lib/config.mjs";
import { writeJsonAtomic } from "../../../lib/json-store.mjs";
import { harnessPaths } from "../../../lib/paths.mjs";
import { createTrackedProcesses } from "../../helpers/tracked-processes.mjs";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const RELAY_BIN = path.join(REPO_ROOT, "bin", "relay.mjs");
export const MOCK_WORKER_PATH = path.join(REPO_ROOT, "tests", "fixtures", "mock-worker.mjs");

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function removeDirWithRetry(dirPath) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      if ((err?.code !== "EPERM" && err?.code !== "EBUSY" && err?.code !== "ENOTEMPTY") || attempt === 7) {
        throw err;
      }
      sleepSync(40 * (attempt + 1));
    }
  }
}

export function makeMockDriver(overrides = {}) {
  return {
    schema: "cli-harness.worker.v1",
    id: "mock-text",
    displayName: "Mock Text Worker",
    command: MOCK_WORKER_PATH,
    versionArgs: ["--version"],
    baseArgs: [],
    modelArgs: ["--model", "{model}"],
    effortArgs: ["--effort", "{effort}"],
    modes: {
      write: ["--mode", "write"],
      readOnly: ["--mode", "read-only"],
    },
    freshArgs: ["--cwd", "{cwd}"],
    resumeArgs: ["--resume", "{sessionId}"],
    logArgs: ["--log-file", "{logFile}"],
    lastMessageArgs: ["-o", "{lastMessageFile}"],
    prompt: {
      via: "stdin",
      args: [],
    },
    env: {},
    activity: {
      ignoreLogPatterns: [],
    },
    output: {
      format: "text",
      messages: [],
      messageJoin: "concat",
      sessionId: {
        from: "log",
        pattern: "(?:Print mode: conversation=|Created conversation )([A-Za-z0-9._-]+)",
      },
      failure: [
        {
          stream: "stderr",
          pattern: "PERMISSION_DENIED_TEST",
          status: "failed",
          reason: "permission_denied",
        },
      ],
    },
    ...overrides,
  };
}

export function makeTestConfig(overrides = {}) {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    worker: "mock-text",
    tiers: {
      strong: { model: "acme/strong-1", worker: null, args: ["--strong-flag"] },
      standard: { model: "acme/standard-1", args: ["--std-flag"] },
      reviewer: { model: "acme/reviewer-1" },
      fast: { model: "acme/fast-1" },
    },
    ...overrides,
  };
}

function cleanInheritedSessionEnv(baseEnv) {
  const cleaned = { ...baseEnv };
  for (const key of [
    "CLI_HARNESS_WORKER",
    "CLI_HARNESS_RUN_ID",
    "CLI_HARNESS_HOME",
    "CLI_HARNESS_USER_HOME",
    "CLI_HARNESS_PORT",
    "CLAUDE_CODE_SESSION_ID",
    "CODEX_THREAD_ID",
    "CODEX_SESSION_ID",
    "OPENCODE_SESSION_ID",
    "CODEX_SANDBOX_NETWORK_DISABLED",
  ]) {
    delete cleaned[key];
  }
  return cleaned;
}

export function createRelaySandbox(prefix = "cli-harness-relay-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const userHomeDir = path.join(root, "user-home");
  const harnessHomeDir = path.join(root, "harness-home");
  const workDir = path.join(root, "acme-shop");
  const outDir = path.join(root, "out");
  fs.mkdirSync(userHomeDir, { recursive: true });
  fs.mkdirSync(harnessHomeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const env = {
    ...cleanInheritedSessionEnv(process.env),
    CLI_HARNESS_TEST: "1",
    CLI_HARNESS_USER_HOME: userHomeDir,
    CLI_HARNESS_HOME: harnessHomeDir,
  };
  const trackedProcesses = createTrackedProcesses();

  const installDriver = (driver) => {
    const filePath = path.join(harnessPaths(env).workers, `${driver.id}.json`);
    writeJsonAtomic(filePath, driver, { env });
    return filePath;
  };

  const writeConfig = (config) => {
    const filePath = harnessPaths(env).config;
    writeJsonAtomic(filePath, config, { env });
    return filePath;
  };

  const writeBrief = (content = "Implement acme-shop feature.\n", filename = "brief.txt") => {
    const filePath = path.join(root, filename);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf8");
    return filePath;
  };

  const initGitRepo = (dir = workDir) => {
    const git = (args) =>
      execFileSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    git(["init", "-b", "main"]);
    git(["config", "core.autocrlf", "false"]);
    git(["config", "user.name", "Demo Developer"]);
    git(["config", "user.email", "demo@users.noreply.github.com"]);
    fs.writeFileSync(path.join(dir, "README.md"), "# acme-shop\n", "utf8");
    git(["add", "README.md"]);
    git(["commit", "-m", "chore: initial demo repo"]);
  };

  const cleanup = async () => {
    await trackedProcesses.killAll();
    removeDirWithRetry(root);
  };

  return {
    root,
    userHomeDir,
    harnessHomeDir,
    workDir,
    outDir,
    env,
    trackPid: trackedProcesses.track,
    installDriver,
    writeConfig,
    writeBrief,
    initGitRepo,
    cleanup,
  };
}

export function watchPidsFile(sb, pidsFile) {
  if (!pidsFile) return () => {};
  let tracked = false;
  const tryTrack = () => {
    if (tracked || !fs.existsSync(pidsFile)) return;
    try {
      const info = JSON.parse(fs.readFileSync(pidsFile, "utf8"));
      tracked = true;
      clearInterval(poll);
      sb.trackPid(info.pid);
      for (const cpid of info.childPids ?? []) sb.trackPid(cpid);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "EPERM" && err?.code !== "EBUSY" && !(err instanceof SyntaxError)) {
        throw err;
      }
    }
  };
  const poll = setInterval(tryTrack, 20);
  poll.unref();
  return () => {
    clearInterval(poll);
    tryTrack();
  };
}

export function runRelaySync(args, env, options = {}) {
  return spawnSync(process.execPath, [RELAY_BIN, ...args], {
    encoding: "utf8",
    env,
    windowsHide: true,
    timeout: 30_000,
    ...options,
  });
}

export function spawnRelay(args, env, options = {}) {
  return spawn(process.execPath, [RELAY_BIN, ...args], {
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
}

export function listRunFiles(env) {
  const runsDir = harnessPaths(env).runs;
  if (!fs.existsSync(runsDir)) return [];
  return fs.readdirSync(runsDir).sort();
}

export function readRunRecords(env) {
  const runsDir = harnessPaths(env).runs;
  if (!fs.existsSync(runsDir)) return [];
  return fs
    .readdirSync(runsDir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => {
      const filePath = path.join(runsDir, name);
      const raw = fs.readFileSync(filePath, "utf8");
      return { filePath, raw, record: JSON.parse(raw) };
    });
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export async function waitFor(predicate, timeoutMs = 10_000, intervalMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}
