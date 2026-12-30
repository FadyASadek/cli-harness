import { spawn } from "node:child_process";
import fs from "node:fs";

import { queryProcesses } from "../process-table.mjs";
import { createRun } from "../run-records.mjs";
import { createOutputParser } from "../worker-output.mjs";
import { chmodPrivateBestEffort } from "./run-dir.mjs";

export const UNTRACKED_CEILING_MS = 12 * 60 * 60 * 1000;
const LOG_DRAIN_CHUNK_BYTES = 64 * 1024;
const PRIVATE_FILE_MODE = 0o600;

function isFiniteNumber(candidate) {
  return typeof candidate === "number" && Number.isFinite(candidate);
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
  backfillProcessIdentity({
    runHandle,
    child,
    isSettled: () => settled,
  });

  const outcome = await new Promise((resolve) => {
    child.stdout?.on("data", (chunk) => {
      stdoutStream.write(chunk);
      parser.pushStdout(chunk);
    });

    child.stderr?.on("data", (chunk) => {
      stderrStream.write(chunk);
      parser.pushStderr(chunk);
      stderr.write(chunk);
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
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
      resolve({
        spawnError: null,
        workerExitCode: code,
        workerSignal: signal,
        workerExitedAtMs: Date.now(),
      });
    });
  });

  await Promise.all([finishWriteStream(stdoutStream), finishWriteStream(stderrStream)]);
  chmodPrivateBestEffort(paths.stdout);
  chmodPrivateBestEffort(paths.stderr);
  chmodPrivateBestEffort(paths.workerLog);
  chmodPrivateBestEffort(paths.lastMessage);

  drainLogFileToParser(paths.workerLog, parser, 0);
  const parsed = parser.finish();

  return {
    ...outcome,
    spawnedAt,
    parsed,
  };
}
