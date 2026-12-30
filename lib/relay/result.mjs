import fs from "node:fs";
import os from "node:os";

import { writeJsonAtomic } from "../json-store.mjs";
import { EXIT_CODES } from "./args.mjs";

export const RESULT_SCHEMA = "cli-harness.result.v1";

const MAX_LAST_MESSAGE_BYTES = 256 * 1024;
const MAX_SUMMARY_TOUCHED_FILES = 40;

function readBoundedTailUtf8(filePath, maxBytes) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size === 0) return null;

  const bytesToRead = Math.min(stat.size, maxBytes);
  const startOffset = stat.size - bytesToRead;
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(bytesToRead);
    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const readNow = fs.readSync(fd, buffer, totalRead, bytesToRead - totalRead, startOffset + totalRead);
      if (readNow <= 0) break;
      totalRead += readNow;
    }
    let slice = buffer.subarray(0, totalRead);
    if (startOffset > 0) {
      let validStart = 0;
      while (validStart < slice.length && (slice[validStart] & 0xc0) === 0x80) {
        validStart += 1;
      }
      slice = slice.subarray(validStart);
    }
    return slice.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function readLastMessageFile(filePath, supported) {
  if (!supported || typeof filePath !== "string" || filePath.length === 0) return null;
  try {
    const raw = readBoundedTailUtf8(filePath, MAX_LAST_MESSAGE_BYTES);
    if (raw === null) return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function signalExitCode(signalName) {
  const num = os.constants.signals[signalName] || 15;
  return 128 + num;
}

function formatTimeoutError(timeoutReason, { stallMinutes, timeoutArg, untrackedCeiling }) {
  if (timeoutReason === "stall") {
    return `worker produced no output, active log lines, or workspace changes for ${stallMinutes}m; terminated by stall watchdog`;
  }
  if (untrackedCeiling) {
    return "worker exceeded the 12h ceiling applied because the run record could not be written";
  }
  return `worker did not finish within --timeout ${timeoutArg ?? ""}`.trim();
}

function makeOutcome(status, reason, exitCode, detail = {}) {
  return {
    status,
    reason,
    exitCode,
    signal: detail.signal ?? null,
    timeoutReason: detail.timeoutReason ?? null,
    error: detail.error ?? null,
  };
}

function classifySpawnError(spawnError) {
  if (spawnError.code === "ENOENT") {
    return makeOutcome("worker_unavailable", "worker_unavailable", EXIT_CODES.WORKER_UNAVAILABLE, {
      error: spawnError.message || "worker binary not found",
    });
  }
  return makeOutcome("failed", "spawn_error", EXIT_CODES.FAILED, {
    error: spawnError.message || String(spawnError),
  });
}

function classifyParsedFailure(parsedFailure, workerSignal) {
  const isTimeout = parsedFailure.status === "timeout";
  return makeOutcome(
    isTimeout ? "timeout" : "failed",
    parsedFailure.reason,
    isTimeout ? EXIT_CODES.TIMEOUT : EXIT_CODES.FAILED,
    {
      signal: workerSignal ?? null,
      error: `driver failure rule matched (${parsedFailure.reason} on ${parsedFailure.stream})`,
    },
  );
}

export function classifyOutcome(info) {
  const {
    abortedSignal = null,
    spawnError = null,
    timeoutReason = null,
    parsedFailure = null,
    readOnly = false,
    readOnlyViolation = null,
    workerExitCode = null,
    workerSignal = null,
    finalMessage = "",
    touchedFiles = null,
    stallMinutes = 0,
    timeoutArg = null,
    untrackedCeiling = false,
  } = info;

  if (abortedSignal) {
    return makeOutcome("aborted", "aborted", signalExitCode(abortedSignal), {
      signal: abortedSignal,
      error: `relay interrupted by ${abortedSignal}; worker process tree terminated`,
    });
  }
  if (spawnError) return classifySpawnError(spawnError);
  if (timeoutReason !== null) {
    return makeOutcome("timeout", timeoutReason, EXIT_CODES.TIMEOUT, {
      signal: workerSignal ?? null,
      timeoutReason,
      error: formatTimeoutError(timeoutReason, { stallMinutes, timeoutArg, untrackedCeiling }),
    });
  }
  if (parsedFailure !== null) return classifyParsedFailure(parsedFailure, workerSignal);
  if (readOnly && readOnlyViolation === true) {
    return makeOutcome("failed", "read_only_violated", EXIT_CODES.FAILED, {
      signal: workerSignal ?? null,
      error: "worktree changed during a --read-only run",
    });
  }
  if (workerExitCode !== 0 || workerSignal !== null) {
    const reason = workerSignal ? "signal" : "exit_nonzero";
    const error = workerSignal
      ? `worker terminated by ${workerSignal}`
      : `worker exited with code ${workerExitCode}`;
    return makeOutcome("failed", reason, EXIT_CODES.FAILED, { signal: workerSignal ?? null, error });
  }
  const hasTouchedFiles = Array.isArray(touchedFiles) && touchedFiles.length > 0;
  if (!readOnly && finalMessage.length === 0 && !hasTouchedFiles) {
    return makeOutcome("failed", "silent_noop", EXIT_CODES.FAILED, {
      error: "worker exited 0 with an empty final message and no touched files in write mode",
    });
  }
  return makeOutcome("completed", null, EXIT_CODES.COMPLETED);
}

export function buildResultRecord(fields) {
  const {
    runId,
    outcome,
    workerExitCode,
    finalMessage,
    touchedFiles,
    readOnly,
    readOnlyViolation,
    sessionId,
    workerId,
    tier,
    model,
    cwd,
    branch,
    startedAtMs,
    finishedAtMs,
    workerMs,
    paths,
  } = fields;

  return {
    schema: RESULT_SCHEMA,
    runId,
    status: outcome.status,
    reason: outcome.reason,
    exitCode: outcome.exitCode,
    workerExitCode,
    signal: outcome.signal,
    timeoutReason: outcome.timeoutReason,
    finalMessage,
    touchedFiles,
    readOnly,
    readOnlyViolation,
    sessionId,
    workerId,
    tier,
    model,
    cwd,
    branch,
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: new Date(finishedAtMs).toISOString(),
    durations: {
      totalMs: Math.max(0, finishedAtMs - startedAtMs),
      workerMs: Math.max(0, workerMs),
    },
    paths: {
      outDir: paths.outDir,
      brief: paths.brief,
      stdout: paths.stdout,
      stderr: paths.stderr,
      workerLog: paths.workerLog,
      lastMessage: fs.existsSync(paths.lastMessage) ? paths.lastMessage : null,
      result: paths.result,
    },
    error: outcome.error,
  };
}

export function writeResultFile(resultPath, payload, env = process.env) {
  writeJsonAtomic(resultPath, payload, { env });
  return payload;
}

export function formatFinalSummary(result) {
  const parts = [`exit ${result.exitCode}`];
  if (result.signal) parts.push(`signal ${result.signal}`);
  if (result.reason) parts.push(`reason ${result.reason}`);
  const modelLabel = result.model ? ` (${result.model})` : "";

  const lines = [
    "",
    `relay: ${result.status} (${parts.join(", ")}) | worker: ${result.workerId}${modelLabel}`,
  ];
  if (result.sessionId) {
    lines.push(`session: ${result.sessionId} (resume with: --resume ${result.sessionId})`);
  }
  if (result.touchedFiles === null) {
    lines.push("touched files: unavailable outside git");
  } else {
    lines.push(`touched files: ${result.touchedFiles.length}`);
    for (const filePath of result.touchedFiles.slice(0, MAX_SUMMARY_TOUCHED_FILES)) {
      lines.push(`  ${filePath}`);
    }
    if (result.touchedFiles.length > MAX_SUMMARY_TOUCHED_FILES) {
      lines.push(`  ... and ${result.touchedFiles.length - MAX_SUMMARY_TOUCHED_FILES} more`);
    }
  }
  if (result.readOnly && result.readOnlyViolation === null) {
    lines.push("read-only check: inconclusive; the workspace state could not be compared");
  }
  if (result.error) {
    lines.push(`error: ${result.error}`);
  }
  lines.push(`output: ${result.paths.outDir}`);
  lines.push(`result: ${result.paths.result}`);
  lines.push("");
  lines.push("--- worker final message ---");
  lines.push(result.finalMessage || "(no final message captured)");
  lines.push("--- end message ---");
  lines.push("");
  lines.push("relay never commits. Review the diff, run project checks, and commit from the orchestrator.");
  return `${lines.join("\n")}\n`;
}
