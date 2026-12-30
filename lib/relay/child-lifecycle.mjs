import { spawn } from "node:child_process";
import fs from "node:fs";

import { collectDescendants, queryProcesses, sameProcess, terminateTree } from "../process-table.mjs";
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

async function queryIdentityPatch(child, query) {
  const procMap = await query().catch(() => null);
  return extractIdentityPatch(procMap, {
    relayPid: process.pid,
    workerPid: child.pid,
    childAlive: !hasChildExited(child),
  });
}

export async function backfillProcessIdentity({
  runHandle,
  child,
  isSettled,
  onWorkerIdentity,
  query = () => queryProcesses({ fresh: true }),
}) {
  if (!child?.pid) return;
  // Without the recorded identity nobody may end this worker after a relay crash, so a failed query is repeated.
  for (let attempt = 1; attempt <= IDENTITY_QUERY_ATTEMPTS && !isSettled(); attempt += 1) {
    const patch = await queryIdentityPatch(child, query);
    if (isSettled()) return;
    if (runHandle && Object.keys(patch).length > 0) {
      safeRecordCall(() => runHandle.update(patch));
    }
    if (isFiniteNumber(patch.workerStartId)) {
      onWorkerIdentity({ pid: child.pid, startId: patch.workerStartId });
      return;
    }
    await delay(IDENTITY_RETRY_DELAY_MS);
  }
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

async function collectWorkerDescendants({ child, workerIdentity, runId, query }) {
  if (hasChildExited(child)) return [];
  const procMap = await query().catch(() => null);
  const root = resolveRootIdentity(child, workerIdentity, procMap);
  return root ? collectDescendants(root, procMap, { runId }) : [];
}

async function killSurvivors(processes, query) {
  if (processes.length === 0) return;
  const procMap = await query().catch(() => null);
  for (const survivor of processes) {
    if (!sameProcess(procMap?.get(survivor.pid), survivor)) continue;
    try {
      process.kill(survivor.pid, "SIGKILL");
    } catch {
      // It exited after the query.
    }
  }
}

async function terminatePosixTree(options) {
  const { child, query = () => queryProcesses({ fresh: true }) } = options;
  if (!child?.pid) return;
  // Tools often run in their own process group, which a group signal does not reach.
  const descendants = await collectWorkerDescendants({ ...options, query });
  await terminatePosixGroup(options);
  await killSurvivors(descendants, query);
}

async function terminatePosixGroup({ child, groupEndedWithWorker = false, graceMs = POSIX_KILL_GRACE_MS }) {
  if (hasChildExited(child) && groupEndedWithWorker) {
    // The group ID is free again and may belong to an unrelated process group.
    destroyChildPipes(child);
    return;
  }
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

function resolveRootIdentity(child, knownIdentity, procMap) {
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
  const pidHolder = procMap.get(rootIdentity.pid);
  // A reused PID means these children belong to an unrelated process.
  if (pidHolder && !sameProcess(pidHolder, rootIdentity)) return;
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
  const rootIdentity = resolveRootIdentity(child, workerIdentity, procMap);

  if (procMap instanceof Map && rootIdentity) {
    const liveRoot = procMap.get(rootIdentity.pid);
    if (sameProcess(liveRoot, rootIdentity)) {
      const outcome = await terminateTree(rootIdentity, procMap, {
        runId,
        outDir,
        terminate,
      });
      if (!hasChildExited(child)) {
        await waitForChildExit(child, 100);
      }
      if (!outcome.ok || !hasChildExited(child)) {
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

const ABORT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const CLOSE_AFTER_TERMINATION_MS = 250;
const HELD_PIPE_QUIET_MS = 10_000;
const HELD_PIPE_MAX_MS = 60_000;
const IDENTITY_QUERY_ATTEMPTS = 3;
const IDENTITY_RETRY_DELAY_MS = 5_000;

function spawnWorkerChild(invocation, cwd, runHandle) {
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
  return { child, spawnedAt };
}

function attachAbortSignalHandlers(onAbort) {
  const entries = ABORT_SIGNALS.map((sig) => {
    const handler = () => onAbort(sig);
    process.on(sig, handler);
    return [sig, handler];
  });
  return () => {
    for (const [sig, handler] of entries) {
      process.off(sig, handler);
    }
  };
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
  onStopAuxiliary = null,
  stderr,
}) {
  const parser = createOutputParser(driver);
  const stdoutStream = createPrivateLogStream(paths.stdout);
  const stderrStream = createPrivateLogStream(paths.stderr);
  const closeStreams = () => Promise.all([finishWriteStream(stdoutStream), finishWriteStream(stderrStream)]);

  let spawned;
  try {
    spawned = spawnWorkerChild(invocation, cwd, runHandle);
  } catch (err) {
    // spawn() throws instead of emitting "error" for cases such as a command line that is too long.
    await closeStreams();
    const failedAt = Date.now();
    return {
      spawnError: err,
      workerExitCode: null,
      workerSignal: null,
      workerExitedAtMs: failedAt,
      abortedSignal: null,
      timeoutReason: null,
      survivingWorkerPid: null,
      spawnedAt: failedAt,
      parsed: parser.finish(),
    };
  }
  const { child, spawnedAt } = spawned;

  let settled = false;
  let abortedSignal = null;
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

  let heldPipeTimer = null;
  let lastOutputAt = spawnedAt;
  let workerExitedAt = null;
  let groupEndedWithWorker = false;
  let settleOutcome;
  const settledOutcome = new Promise((resolve) => {
    settleOutcome = resolve;
  });

  const stopWatchers = () => {
    clearTimeout(hardTimeoutTimer);
    clearTimeout(heldPipeTimer);
    watchdog.stop();
    if (onStopAuxiliary) onStopAuxiliary();
  };

  const settle = (exit) => {
    if (settled) return;
    settled = true;
    stopWatchers();
    settleOutcome({ workerExitedAtMs: Date.now(), ...exit });
  };

  const settleWithChildState = () => {
    settle({ spawnError: null, workerExitCode: child.exitCode, workerSignal: child.signalCode });
  };

  const endWorker = async () => {
    try {
      await terminateWorkerTree({ child, workerIdentity, runId, outDir: paths.outDir, groupEndedWithWorker });
    } catch (err) {
      stderr.write(`relay: warning: could not end the worker cleanly (${err.message})\n`);
    }
    // "close" never arrives when the worker survives, so the run settles without it.
    await delay(CLOSE_AFTER_TERMINATION_MS);
    settleWithChildState();
  };

  const beginTermination = () => {
    stopWatchers();
    terminationPromise = endWorker();
  };

  const triggerTimeout = (reason) => {
    if (settled || terminationPromise) return;
    timeoutReason = reason;
    beginTermination();
  };

  const settleOnceHeldPipesAreQuiet = () => {
    if (settled || terminationPromise) return;
    const quietAt = lastOutputAt + HELD_PIPE_QUIET_MS;
    const waitMs = Math.min(quietAt, workerExitedAt + HELD_PIPE_MAX_MS) - Date.now();
    if (waitMs > 0) {
      heldPipeTimer = setTimeout(settleOnceHeldPipesAreQuiet, waitMs);
      return;
    }
    stderr.write("relay: note: the worker exited, but a process it started still holds its output open; finishing without it\n");
    destroyChildPipes(child);
    settleWithChildState();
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

  const removeSignalHandlers = attachAbortSignalHandlers((sig) => {
    if (settled || terminationPromise) return;
    abortedSignal = sig;
    beginTermination();
  });

  child.stdout?.on("data", (chunk) => {
    lastOutputAt = Date.now();
    watchdog.noteActivity();
    stdoutStream.write(chunk);
    parser.pushStdout(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    lastOutputAt = Date.now();
    watchdog.noteActivity();
    stderrStream.write(chunk);
    parser.pushStderr(chunk);
    stderr.write(chunk);
  });
  child.on("error", (err) => {
    // A failed kill also emits "error"; only a child without a PID failed to start.
    if (!child.pid) settle({ spawnError: err, workerExitCode: null, workerSignal: null });
  });
  child.once("exit", () => {
    workerExitedAt = Date.now();
    lastOutputAt = workerExitedAt;
    groupEndedWithWorker = !isPosixGroupAlive(child.pid);
    settleOnceHeldPipesAreQuiet();
  });
  child.once("close", settleWithChildState);

  let outcome;
  try {
    outcome = await settledOutcome;
    await terminationPromise;
  } finally {
    removeSignalHandlers();
  }

  await closeStreams();
  chmodPrivateBestEffort(paths.stdout);
  chmodPrivateBestEffort(paths.stderr);
  chmodPrivateBestEffort(paths.workerLog);
  chmodPrivateBestEffort(paths.lastMessage);

  drainLogFileToParser(paths.workerLog, parser, watchdog.getParsedLogOffset());
  const parsed = parser.finish();

  return {
    ...outcome,
    abortedSignal,
    timeoutReason,
    survivingWorkerPid: terminationPromise && !hasChildExited(child) ? child.pid : null,
    spawnedAt,
    parsed,
  };
}
