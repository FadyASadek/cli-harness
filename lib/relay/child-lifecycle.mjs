import { spawn } from "node:child_process";
import fs from "node:fs";

import { queryProcesses, sameProcess, terminateTree } from "../process-table.mjs";
import { createRun } from "../run-records.mjs";
import { createOutputParser } from "../worker-output.mjs";
import { chmodPrivateBestEffort } from "./run-dir.mjs";
import { createActivityThrottler, createStallWatchdog } from "./watchdog.mjs";

export const UNTRACKED_CEILING_MS = 12 * 60 * 60 * 1000;
const LOG_DRAIN_CHUNK_BYTES = 64 * 1024;
const PRIVATE_FILE_MODE = 0o600;
const POSIX_KILL_GRACE_MS = 1_500;
const POSIX_POLL_INTERVAL_MS = 40;
const WINDOWS_PIPE_WAIT_MS = 300;

function isFiniteNumber(candidate) {
  return typeof candidate === "number" && Number.isFinite(candidate);
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function waitForChildExit(child, timeoutMs) {
  if (!child || hasChildExited(child)) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off("exit", finish);
      child.off("close", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    child.once("exit", finish);
    child.once("close", finish);
  });
}

export function hasChildExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

export function resolveEffectiveHardTimeoutMs(hardTimeoutMs, hasRunRecord, ceilingMs = UNTRACKED_CEILING_MS) {
  if (hasRunRecord) {
    return { effectiveHardTimeoutMs: hardTimeoutMs, untrackedCeiling: false };
  }
  if (hardTimeoutMs === null) {
    return { effectiveHardTimeoutMs: ceilingMs, untrackedCeiling: true };
  }
  if (ceilingMs < hardTimeoutMs) {
    return { effectiveHardTimeoutMs: ceilingMs, untrackedCeiling: true };
  }
  return { effectiveHardTimeoutMs: hardTimeoutMs, untrackedCeiling: false };
}

export function safeRecordCall(fn) {
  try {
    return fn();
  } catch {
    return null;
  }
}

export function createRelayRunRecord(fields, env, stderr) {
  try {
    return createRun(fields, env);
  } catch (err) {
    if (err?.code === "ERR_TEST_GUARD_REAL_HOME") throw err;
    stderr.write(
      `relay: warning: could not write run record (${err.message}); continuing with a 12h hard timeout ceiling\n`,
    );
    return null;
  }
}

export function extractIdentityPatch(procMap, { relayPid, workerPid, childAlive }) {
  if (!(procMap instanceof Map)) return {};
  const patch = {};

  const relayProc = procMap.get(relayPid);
  if (relayProc && isFiniteNumber(relayProc.startId) && isFiniteNumber(relayProc.createdAt)) {
    patch.relayStartId = relayProc.startId;
    patch.relayCreatedAt = relayProc.createdAt;
  }

  if (childAlive && Number.isInteger(workerPid) && workerPid > 0) {
    const workerProc = procMap.get(workerPid);
    if (
      workerProc &&
      workerProc.parentPid === relayPid &&
      isFiniteNumber(workerProc.startId) &&
      isFiniteNumber(workerProc.createdAt)
    ) {
      patch.workerStartId = workerProc.startId;
      patch.workerCreatedAt = workerProc.createdAt;
      if (typeof workerProc.name === "string" && workerProc.name.length > 0) {
        patch.workerName = workerProc.name;
      }
    }
  }

  return patch;
}

export function backfillProcessIdentity({
  runHandle,
  child,
  isSettled,
  onWorkerIdentity,
  query = () => queryProcesses({ fresh: true }),
}) {
  if (!child?.pid) return Promise.resolve();
  return Promise.resolve()
    .then(() => query())
    .then((procMap) => {
      if (isSettled() || !(procMap instanceof Map)) return;
      const patch = extractIdentityPatch(procMap, {
        relayPid: process.pid,
        workerPid: child.pid,
        childAlive: !hasChildExited(child),
      });
      if (isFiniteNumber(patch.workerStartId) && onWorkerIdentity) {
        onWorkerIdentity({ pid: child.pid, startId: patch.workerStartId });
      }
      if (runHandle && Object.keys(patch).length > 0 && !isSettled()) {
        safeRecordCall(() => runHandle.update(patch));
      }
    })
    .catch(() => {});
}

export function drainLogFileToParser(logPath, parser, startOffset = 0) {
  let fd;
  try {
    fd = fs.openSync(logPath, "r");
  } catch {
    return;
  }
  try {
    const stat = fs.fstatSync(fd);
    let offset = stat.size < startOffset ? 0 : startOffset;
    const buffer = Buffer.allocUnsafe(LOG_DRAIN_CHUNK_BYTES);
    while (offset < stat.size) {
      const toRead = Math.min(LOG_DRAIN_CHUNK_BYTES, stat.size - offset);
      const bytesRead = fs.readSync(fd, buffer, 0, toRead, offset);
      if (bytesRead <= 0) break;
      parser.pushLog(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
  } catch {
    // Unreadable log at exit still lets stdout/stderr parsing complete.
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Descriptor already closed.
    }
  }
}

function signalPosixGroup(child, signal) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
    return;
  } catch (err) {
    if (err?.code === "ESRCH") return;
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

function isPosixGroupAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function destroyChildPipes(child) {
  child?.stdout?.destroy();
  child?.stderr?.destroy();
}

async function terminatePosixTree({ child, graceMs = POSIX_KILL_GRACE_MS }) {
  if (!child?.pid) return;
  if (!hasChildExited(child) || isPosixGroupAlive(child.pid)) {
    signalPosixGroup(child, "SIGTERM");
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (hasChildExited(child) && !isPosixGroupAlive(child.pid)) {
      destroyChildPipes(child);
      return;
    }
    await delay(POSIX_POLL_INTERVAL_MS);
  }

  if (!hasChildExited(child) || isPosixGroupAlive(child.pid)) {
    signalPosixGroup(child, "SIGKILL");
    await delay(POSIX_POLL_INTERVAL_MS);
  }
  destroyChildPipes(child);
}

function resolveWindowsRootIdentity(child, knownIdentity, procMap) {
  if (knownIdentity && isFiniteNumber(knownIdentity.startId)) {
    return knownIdentity;
  }
  if (!child?.pid || hasChildExited(child) || !(procMap instanceof Map)) return null;
  const live = procMap.get(child.pid);
  if (live && live.parentPid === process.pid && isFiniteNumber(live.startId)) {
    return { pid: live.pid, startId: live.startId };
  }
  return null;
}

async function cleanupWindowsStrayChildren({ rootIdentity, procMap, runId, outDir, terminate }) {
  if (!rootIdentity || !(procMap instanceof Map)) return;
  for (const candidate of procMap.values()) {
    if (candidate.pid === process.pid || candidate.parentPid !== rootIdentity.pid) continue;
    if (!isFiniteNumber(candidate.startId) || candidate.startId < rootIdentity.startId) continue;
    await terminateTree(candidate, procMap, {
      runId,
      outDir,
      requireProof: false,
      terminate,
    });
  }
}

async function terminateWindowsTree({
  child,
  workerIdentity,
  runId,
  outDir,
  query = () => queryProcesses({ fresh: true }),
  terminate,
}) {
  if (!child?.pid) return;
  const procMap = await query();
  const rootIdentity = resolveWindowsRootIdentity(child, workerIdentity, procMap);

  if (procMap instanceof Map && rootIdentity) {
    const liveRoot = procMap.get(rootIdentity.pid);
    if (sameProcess(liveRoot, rootIdentity)) {
      const outcome = await terminateTree(rootIdentity, procMap, {
        runId,
        outDir,
        terminate,
      });
      if (!outcome.ok || !hasChildExited(child)) {
        await delay(100);
        const postMap = await query();
        if (postMap instanceof Map) {
          if (sameProcess(postMap.get(rootIdentity.pid), rootIdentity)) {
            await terminateTree(rootIdentity, postMap, { runId, outDir, terminate });
          } else {
            await cleanupWindowsStrayChildren({
              rootIdentity,
              procMap: postMap,
              runId,
              outDir,
              terminate,
            });
          }
        }
      }
    } else {
      await cleanupWindowsStrayChildren({ rootIdentity, procMap, runId, outDir, terminate });
    }
  } else if (!hasChildExited(child)) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Child already exited.
    }
  }

  if (!hasChildExited(child)) {
    await waitForChildExit(child, WINDOWS_PIPE_WAIT_MS);
  }
  destroyChildPipes(child);
}

export async function terminateWorkerTree(options) {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    await terminateWindowsTree(options);
    return;
  }
  await terminatePosixTree(options);
}

function createPrivateLogStream(filePath) {
  const stream = fs.createWriteStream(filePath, { flags: "w", mode: PRIVATE_FILE_MODE });
  stream.on("error", () => {
    // Prevent unhandled stream errors from crashing finalization.
  });
  chmodPrivateBestEffort(filePath);
  return stream;
}

function finishWriteStream(stream) {
  return new Promise((resolve) => {
    if (!stream || stream.destroyed || stream.writableFinished) {
      resolve();
      return;
    }
    const done = () => {
      stream.off("finish", done);
      stream.off("error", done);
      stream.off("close", done);
      resolve();
    };
    stream.once("finish", done);
    stream.once("error", done);
    stream.once("close", done);
    stream.end();
  });
}

function buildSpawnEnv(invocationEnv, cwd) {
  const nextEnv = { ...invocationEnv };
  if (Object.hasOwn(nextEnv, "PWD")) {
    nextEnv.PWD = cwd;
  }
  return nextEnv;
}

export async function executeWorker({
  driver,
  invocation,
  cwd,
  paths,
  runHandle,
  runId,
  startedAtMs,
  stallMinutes = 0,
  effectiveHardTimeoutMs = null,
  stderr,
}) {
  const parser = createOutputParser(driver);
  const stdoutStream = createPrivateLogStream(paths.stdout);
  const stderrStream = createPrivateLogStream(paths.stderr);

  const spawnedAt = Date.now();
  const child = spawn(invocation.file, invocation.args, {
    cwd,
    env: buildSpawnEnv(invocation.env, cwd),
    stdio: [invocation.stdin !== null ? "pipe" : "ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });

  if (runHandle && child.pid) {
    safeRecordCall(() => runHandle.update({ workerPid: child.pid, spawnedAt }));
  }

  if (invocation.stdin !== null && child.stdin) {
    child.stdin.on("error", () => {
      // Ignore EPIPE when a worker exits before consuming stdin.
    });
    child.stdin.end(invocation.stdin, "utf8");
  }

  let settled = false;
  let timeoutReason = null;
  let hardTimeoutTimer = null;
  let workerIdentity = null;
  let terminationPromise = null;

  backfillProcessIdentity({
    runHandle,
    child,
    isSettled: () => settled,
    onWorkerIdentity: (identity) => {
      workerIdentity = identity;
    },
  });

  const stopWatchers = () => {
    if (hardTimeoutTimer) {
      clearTimeout(hardTimeoutTimer);
      hardTimeoutTimer = null;
    }
    watchdog.stop();
  };

  const triggerTimeout = (reason) => {
    if (settled || timeoutReason !== null) return;
    timeoutReason = reason;
    stopWatchers();
    terminationPromise = terminateWorkerTree({
      child,
      workerIdentity,
      runId,
      outDir: paths.outDir,
    });
  };

  const watchdog = createStallWatchdog({
    workdir: cwd,
    outDir: paths.outDir,
    logPath: paths.workerLog,
    ignoreLogPatterns: driver.activity.ignoreLogPatterns,
    stallMin: stallMinutes,
    onStall: () => triggerTimeout("stall"),
    onActivity: createActivityThrottler({ runHandle, initialAt: startedAtMs }),
    onLogChunk: (chunk) => parser.pushLog(chunk),
  });

  if (effectiveHardTimeoutMs !== null) {
    hardTimeoutTimer = setTimeout(() => triggerTimeout("limit"), effectiveHardTimeoutMs);
  }

  const outcome = await new Promise((resolve) => {
    child.stdout?.on("data", (chunk) => {
      watchdog.noteActivity();
      stdoutStream.write(chunk);
      parser.pushStdout(chunk);
    });

    child.stderr?.on("data", (chunk) => {
      watchdog.noteActivity();
      stderrStream.write(chunk);
      parser.pushStderr(chunk);
      stderr.write(chunk);
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      stopWatchers();
      resolve({
        spawnError: err,
        workerExitCode: null,
        workerSignal: null,
        workerExitedAtMs: Date.now(),
      });
    });

    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      stopWatchers();
      resolve({
        spawnError: null,
        workerExitCode: code,
        workerSignal: signal,
        workerExitedAtMs: Date.now(),
      });
    });
  });

  if (terminationPromise) {
    await terminationPromise;
  } else if (timeoutReason !== null && process.platform !== "win32") {
    signalPosixGroup(child, "SIGKILL");
  }

  await Promise.all([finishWriteStream(stdoutStream), finishWriteStream(stderrStream)]);
  chmodPrivateBestEffort(paths.stdout);
  chmodPrivateBestEffort(paths.stderr);
  chmodPrivateBestEffort(paths.workerLog);
  chmodPrivateBestEffort(paths.lastMessage);

  drainLogFileToParser(paths.workerLog, parser, watchdog.getParsedLogOffset());
  const parsed = parser.finish();

  return {
    ...outcome,
    timeoutReason,
    spawnedAt,
    parsed,
  };
}
