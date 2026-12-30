import { execFile, spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { harnessPaths } from "../lib/paths.mjs";
import { acquireLock, isPidAlive, releaseLockSync } from "./lib/lock-file.mjs";
import {
  BOARD_APP_ID,
  BOARD_VERSION,
  probeBoardHealth,
  resolveBoardPort,
} from "./lib/server-health.mjs";
import { stopBoardServer } from "./lib/server-state.mjs";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_SCRIPT = join(MODULE_DIR, "server.mjs");
const STARTUP_TIMEOUT_MS = 8_000;
const WMI_LAUNCH_TIMEOUT_MS = 8_000;
const POLL_INTERVAL_MS = 80;

// WMI Win32_Process.Create inherits no handles and joins no job of the caller, so callers capturing
// stdout/stderr never hang waiting for the background board server. No .NET constructors are used.
const WMI_LAUNCH_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$commandLine = $env:CLI_HARNESS_BOARD_LAUNCH_COMMAND",
  "$folder = $env:CLI_HARNESS_BOARD_LAUNCH_FOLDER",
  "Remove-Item Env:CLI_HARNESS_BOARD_LAUNCH_COMMAND, Env:CLI_HARNESS_BOARD_LAUNCH_FOLDER",
  "$environment = @(Get-ChildItem Env: | ForEach-Object { $_.Name + '=' + $_.Value })",
  "$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; EnvironmentVariables = $environment }",
  "$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $commandLine; CurrentDirectory = $folder; ProcessStartupInformation = $startup }",
  "if ($created.ReturnValue -ne 0) { throw ('Win32_Process.Create returned ' + $created.ReturnValue) }",
  "[string]$created.ProcessId",
].join("\n");

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function buildForeignPortError(port, reason) {
  return new Error(
    `Port ${port} is already in use by another program, not ${BOARD_APP_ID} (${reason || "unexpected response"}).`,
  );
}

function buildUnresponsiveError(port) {
  return new Error(`Board server on 127.0.0.1:${port} did not answer.`);
}

function isMatchingVersion(probe) {
  return probe.status === BOARD_APP_ID && probe.version === BOARD_VERSION;
}

function launchThroughWmi(serverScript, childEnv) {
  const baseEnv = {};
  for (const key of ["SystemRoot", "SYSTEMROOT", "ComSpec", "COMSPEC", "Path", "PATH", "TEMP", "TMP"]) {
    if (process.env[key] !== undefined && childEnv[key] === undefined) {
      baseEnv[key] = process.env[key];
    }
  }
  const env = {
    ...baseEnv,
    ...childEnv,
    CLI_HARNESS_BOARD_LAUNCH_COMMAND: `"${process.execPath}" "${serverScript}"`,
    CLI_HARNESS_BOARD_LAUNCH_FOLDER: MODULE_DIR,
  };
  return new Promise((resolveLaunch) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", WMI_LAUNCH_SCRIPT],
      { env, windowsHide: true, encoding: "utf8", timeout: WMI_LAUNCH_TIMEOUT_MS },
      (err, stdout) => {
        const pid = Number(String(stdout).trim());
        resolveLaunch(!err && Number.isInteger(pid) && pid > 0 ? pid : null);
      },
    );
  });
}

function spawnDetachedServer(serverScript, childEnv) {
  const child = spawn(process.execPath, [serverScript], {
    cwd: MODULE_DIR,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env: childEnv,
  });
  let exitedEarly = false;
  let exitCode = null;
  child.once("exit", (code) => {
    exitedEarly = true;
    exitCode = code;
  });
  child.unref();
  return {
    get exitedEarly() {
      return exitedEarly;
    },
    get exitCode() {
      return exitCode;
    },
  };
}

async function startServerProcess(serverScript, port, env) {
  const childEnv = { ...env, CLI_HARNESS_PORT: String(port) };
  if (process.platform === "win32") {
    const pid = await launchThroughWmi(serverScript, childEnv);
    if (pid !== null) {
      return {
        get exitedEarly() {
          return !isPidAlive(pid);
        },
        exitCode: null,
      };
    }
  }
  return spawnDetachedServer(serverScript, childEnv);
}

async function waitForServerHealth(port, childStatus, deadline, initialStatus) {
  let lastStatus = initialStatus;
  while (Date.now() <= deadline) {
    const remainingMs = Math.max(200, Math.min(1_000, deadline - Date.now()));
    const probe = await probeBoardHealth(port, { timeoutMs: remainingMs });
    lastStatus = probe.status;
    if (isMatchingVersion(probe)) {
      return probe;
    }
    if (probe.status === BOARD_APP_ID && !childStatus) {
      return probe;
    }
    if (probe.status === "foreign") {
      throw buildForeignPortError(port, probe.reason);
    }
    if (probe.status === "unused" && childStatus?.exitedEarly) {
      const finalProbe = await probeBoardHealth(port, { timeoutMs: 1_000 });
      lastStatus = finalProbe.status;
      if (isMatchingVersion(finalProbe)) return finalProbe;
      if (finalProbe.status === "foreign") throw buildForeignPortError(port, finalProbe.reason);
      if (finalProbe.status !== "timeout") {
        throw new Error(`Board server exited immediately (exit code ${childStatus.exitCode ?? "unknown"}).`);
      }
    }
    if (Date.now() + POLL_INTERVAL_MS > deadline) break;
    await delay(POLL_INTERVAL_MS);
  }
  if (lastStatus === "timeout") {
    throw buildUnresponsiveError(port);
  }
  throw new Error(`Timed out after ${STARTUP_TIMEOUT_MS}ms waiting for board server on 127.0.0.1:${port}.`);
}

async function stopOutdatedServerOrThrow(port, probe, env) {
  const stopResult = await stopBoardServer({ env, port });
  if (!stopResult.stopped && stopResult.reason !== "not_running") {
    throw new Error(
      `Board server on 127.0.0.1:${port} is version ${probe.version || "unknown"} (expected ${BOARD_VERSION}), ` +
        `and could not be stopped safely (${stopResult.reason}).`,
    );
  }
}

export async function ensureServer({ port, env = process.env } = {}) {
  const resolvedPort = port !== undefined ? port : resolveBoardPort(env);
  if (!Number.isInteger(resolvedPort) || resolvedPort <= 0 || resolvedPort > 65535) {
    throw new RangeError(`ensureServer requires a concrete port (1..65535), got ${String(resolvedPort)}`);
  }

  const url = `http://127.0.0.1:${resolvedPort}`;
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  const initialProbe = await probeBoardHealth(resolvedPort);
  if (isMatchingVersion(initialProbe)) {
    return { url, port: resolvedPort, pid: initialProbe.pid, version: initialProbe.version, started: false, restarted: false };
  }
  if (initialProbe.status === "foreign") {
    throw buildForeignPortError(resolvedPort, initialProbe.reason);
  }
  if (initialProbe.status === "timeout") {
    const recovered = await waitForServerHealth(resolvedPort, null, deadline, "timeout");
    if (isMatchingVersion(recovered)) {
      return { url, port: resolvedPort, pid: recovered.pid, version: recovered.version, started: false, restarted: false };
    }
  }

  const lockPath = join(harnessPaths(env).home, ".server-start.lock");
  const lock = await acquireLock(lockPath, { waitMs: Math.max(0, deadline - Date.now()), staleMs: 15_000, env });
  if (!lock) {
    // Never spawn a second server when the startup lock could not be acquired.
    const finalProbe = await probeBoardHealth(resolvedPort);
    if (isMatchingVersion(finalProbe)) {
      return { url, port: resolvedPort, pid: finalProbe.pid, version: finalProbe.version, started: false, restarted: false };
    }
    if (finalProbe.status === "foreign") {
      throw buildForeignPortError(resolvedPort, finalProbe.reason);
    }
    if (finalProbe.status === "timeout") {
      throw buildUnresponsiveError(resolvedPort);
    }
    throw new Error(`Timed out waiting for board server startup lock on 127.0.0.1:${resolvedPort}.`);
  }

  try {
    const lockedProbe = await probeBoardHealth(resolvedPort);
    if (isMatchingVersion(lockedProbe)) {
      return { url, port: resolvedPort, pid: lockedProbe.pid, version: lockedProbe.version, started: false, restarted: false };
    }
    if (lockedProbe.status === "foreign") {
      throw buildForeignPortError(resolvedPort, lockedProbe.reason);
    }
    let activeProbe = lockedProbe;
    if (activeProbe.status === "timeout") {
      activeProbe = await waitForServerHealth(resolvedPort, null, deadline, "timeout");
      if (isMatchingVersion(activeProbe)) {
        return { url, port: resolvedPort, pid: activeProbe.pid, version: activeProbe.version, started: false, restarted: false };
      }
    }

    let restarted = false;
    if (activeProbe.status === BOARD_APP_ID) {
      await stopOutdatedServerOrThrow(resolvedPort, activeProbe, env);
      restarted = true;
    }

    const childStatus = await startServerProcess(SERVER_SCRIPT, resolvedPort, env);
    const live = await waitForServerHealth(resolvedPort, childStatus, Date.now() + STARTUP_TIMEOUT_MS, "unused");
    return { url, port: resolvedPort, pid: live.pid, version: live.version, started: true, restarted };
  } finally {
    releaseLockSync(lock);
  }
}

function isExecutedDirectly(metaUrl) {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(metaUrl)).toLowerCase();
}

async function runCliMain(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write("Usage: ensure-server.mjs\nStarts the live board server in the background if not running, or restarts an outdated version, and prints its URL.\n");
    return;
  }
  try {
    const outcome = await ensureServer({ env: process.env });
    process.stdout.write(`${outcome.url}\n`);
  } catch (err) {
    process.stderr.write(`${err?.message || String(err)}\n`);
    process.exitCode = 1;
  }
}

if (isExecutedDirectly(import.meta.url)) {
  void runCliMain(process.argv.slice(2));
}
