import { execFile } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";

import { readJson, writeJsonAtomic } from "../../lib/json-store.mjs";
import { assertWritablePath, harnessPaths } from "../../lib/paths.mjs";
import {
  parseCimJson,
  parseLinuxStat,
  parsePs,
  sameProcess,
} from "../../lib/process-table.mjs";
import { isPidAlive } from "./lock-file.mjs";
import { BOARD_APP_ID, probeBoardHealth } from "./server-health.mjs";

export const SERVER_STATE_SCHEMA = "cli-harness.board-server.v1";

const QUERY_TIMEOUT_MS = 10_000;
const KILL_TIMEOUT_MS = 10_000;
const STOP_WAIT_TIMEOUT_MS = 5_000;
const POSIX_SIGTERM_WAIT_MS = 2_000;

let cachedSelfStartIdPromise = null;

function isFiniteNumber(candidate) {
  return typeof candidate === "number" && Number.isFinite(candidate);
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function execText(file, args, options = {}) {
  return new Promise((resolveExec) => {
    execFile(
      file,
      args,
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: QUERY_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        ...options,
      },
      (err, stdout) => {
        if (err || typeof stdout !== "string") resolveExec(null);
        else resolveExec(stdout);
      },
    );
  });
}

function queryLinuxSingleProcess(pid) {
  try {
    const statText = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const parsed = parseLinuxStat(statText);
    if (!parsed || parsed.state === "Z") return null;
    return parsed;
  } catch {
    return null;
  }
}

async function queryWindowsSingleProcess(pid) {
  // No .NET constructors so this runs cleanly under PowerShell Constrained Language Mode.
  const command =
    `Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" ` +
    "-Property ProcessId,ParentProcessId,Name,CreationDate,WorkingSetSize,CommandLine | " +
    "Select-Object ProcessId,ParentProcessId,Name,CreationDate,WorkingSetSize,CommandLine | " +
    "ConvertTo-Json -Compress -Depth 2";
  const stdout = await execText("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-WindowStyle",
    "Hidden",
    "-Command",
    command,
  ]);
  if (!stdout) return null;
  return parseCimJson(stdout)?.get(pid) ?? null;
}

async function queryMacOsSingleProcess(pid) {
  const psEnv = { ...process.env, LC_ALL: "C", TZ: "UTC" };
  const stdout = await execText("ps", ["-p", String(pid), "-o", "pid=,ppid=,pgid=,lstart=,rss=,comm="], {
    env: psEnv,
  });
  if (!stdout) return null;
  return parsePs(stdout)?.get(pid) ?? null;
}

export async function querySingleProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") return queryLinuxSingleProcess(pid);
  if (process.platform === "win32") return queryWindowsSingleProcess(pid);
  return queryMacOsSingleProcess(pid);
}

export function getCurrentProcessStartId() {
  cachedSelfStartIdPromise ??= querySingleProcess(process.pid).then((proc) =>
    isFiniteNumber(proc?.startId) ? proc.startId : null,
  );
  return cachedSelfStartIdPromise;
}

export function serverStatePath(env = process.env) {
  return join(harnessPaths(env).home, "board-server.json");
}

export function readServerState(env = process.env) {
  const parsed = readJson(serverStatePath(env));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.schema !== SERVER_STATE_SCHEMA) return null;
  if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
  if (!isFiniteNumber(parsed.startId)) return null;
  if (typeof parsed.version !== "string" || parsed.version.trim().length === 0) return null;
  if (!Number.isInteger(parsed.port) || parsed.port <= 0 || parsed.port > 65535) return null;
  return {
    schema: SERVER_STATE_SCHEMA,
    pid: parsed.pid,
    startId: parsed.startId,
    version: parsed.version,
    port: parsed.port,
    startedAt: isFiniteNumber(parsed.startedAt) ? parsed.startedAt : null,
  };
}

export function writeServerState(state, env = process.env) {
  const payload = {
    schema: SERVER_STATE_SCHEMA,
    pid: state.pid,
    startId: state.startId,
    version: state.version,
    port: state.port,
    startedAt: isFiniteNumber(state.startedAt) ? state.startedAt : Date.now(),
  };
  writeJsonAtomic(serverStatePath(env), payload, { env });
  return payload;
}

export function removeServerStateIfOwned(identity, env = process.env) {
  const statePath = serverStatePath(env);
  const current = readServerState(env);
  if (!current || current.pid !== identity.pid || current.startId !== identity.startId) {
    return false;
  }
  assertWritablePath(statePath, env);
  try {
    fs.unlinkSync(statePath);
    return true;
  } catch {
    return false;
  }
}

function terminateSingleWindowsPid(pid) {
  return new Promise((resolveKill, rejectKill) => {
    // Never pass /T: only the verified board server process may be ended.
    execFile(
      "taskkill",
      ["/F", "/PID", String(pid)],
      { windowsHide: true, timeout: KILL_TIMEOUT_MS },
      (err) => {
        if (!err || !isPidAlive(pid)) resolveKill();
        else rejectKill(err);
      },
    );
  });
}

async function terminateSinglePosixPid(identity, queryProc) {
  try {
    process.kill(identity.pid, "SIGTERM");
  } catch (err) {
    if (err?.code === "ESRCH") return;
    throw err;
  }

  const graceDeadline = Date.now() + POSIX_SIGTERM_WAIT_MS;
  while (Date.now() < graceDeadline) {
    const live = await queryProc(identity.pid);
    if (!sameProcess(live, identity)) return;
    await delay(50);
  }

  const stillAlive = await queryProc(identity.pid);
  if (!sameProcess(stillAlive, identity)) return;
  try {
    process.kill(identity.pid, "SIGKILL");
  } catch (err) {
    if (err?.code !== "ESRCH") throw err;
  }
}

async function waitForServerExit(state, options) {
  const { probeHealth, queryProc, timeoutMs } = options;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const live = await queryProc(state.pid);
    if (!sameProcess(live, state)) {
      const probe = await probeHealth(state.port, { timeoutMs: 400 });
      if (probe.status === "unused") return true;
    }
    await delay(60);
  }
  const finalLive = await queryProc(state.pid);
  return !sameProcess(finalLive, state);
}

export async function stopBoardServer({
  env = process.env,
  port,
  probeHealth = probeBoardHealth,
  queryProc = querySingleProcess,
  terminatePid,
  timeoutMs = STOP_WAIT_TIMEOUT_MS,
} = {}) {
  const state = readServerState(env);
  if (!state) {
    return { stopped: false, reason: "no_state_file" };
  }
  if (port !== undefined && state.port !== port) {
    return { stopped: false, reason: "port_mismatch", state };
  }

  const health = await probeHealth(state.port);
  if (health.status === "unused") {
    const live = await queryProc(state.pid);
    if (!sameProcess(live, state)) {
      removeServerStateIfOwned(state, env);
      return { stopped: false, reason: "not_running", state };
    }
    return { stopped: false, reason: "health_mismatch", state };
  }

  const healthMatches =
    health.status === BOARD_APP_ID &&
    health.pid === state.pid &&
    (health.startId === null || health.startId === state.startId);
  if (!healthMatches) {
    return { stopped: false, reason: "health_mismatch", state };
  }

  const liveProc = await queryProc(state.pid);
  if (!sameProcess(liveProc, state)) {
    return { stopped: false, reason: "identity_mismatch", state };
  }
  if (state.pid === process.pid) {
    return { stopped: false, reason: "self_protected", state };
  }

  if (typeof terminatePid === "function") {
    await terminatePid(state.pid);
  } else if (process.platform === "win32") {
    await terminateSingleWindowsPid(state.pid);
  } else {
    await terminateSinglePosixPid(state, queryProc);
  }

  const exited = await waitForServerExit(state, { probeHealth, queryProc, timeoutMs });
  if (!exited) {
    return { stopped: false, reason: "terminate_timeout", state };
  }

  removeServerStateIfOwned(state, env);
  return {
    stopped: true,
    pid: state.pid,
    startId: state.startId,
    port: state.port,
    version: state.version,
  };
}
