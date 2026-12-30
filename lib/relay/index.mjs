import path from "node:path";

import { loadOrchestrators } from "../orchestrators.mjs";
import {
  EXIT_CODES,
  HELP_TEXT,
  parseRelayArgs,
  readBriefContent,
  RelayUnavailableError,
  RelayUsageError,
  validateOutDir,
  validateWorkingDirectory,
} from "./args.mjs";
import {
  createRelayRunRecord,
  executeWorker,
  resolveEffectiveHardTimeoutMs,
  safeRecordCall,
} from "./child-lifecycle.mjs";
import {
  captureGitSnapshot,
  captureWorktreeFingerprint,
  computeReadOnlyViolation,
  diffGitSnapshots,
  gitCurrentBranch,
} from "./git-state.mjs";
import {
  buildCheckedInvocation,
  detectOrchestratorContext,
  enforcePreRunGuards,
  loadValidatedConfig,
  resolveDispatchTarget,
} from "./guards.mjs";
import {
  buildResultRecord,
  classifyOutcome,
  formatFinalSummary,
  readLastMessageFile,
  writeResultFile,
} from "./result.mjs";
import {
  generateRunId,
  listRelayArtifactPaths,
  planRunPaths,
  prepareRunDir,
} from "./run-dir.mjs";
import { startStartupSweep } from "./sweep.mjs";

const DRY_RUN_SCHEMA = "cli-harness.dry-run.v1";

function buildDryRunPayload({ opts, target, orchestratorCtx, paths, invocation }) {
  return {
    schema: DRY_RUN_SCHEMA,
    dryRun: true,
    workerId: target.workerId,
    displayName: target.driver.displayName,
    tier: target.tierName,
    model: target.model,
    effort: target.effort,
    mode: opts.readOnly ? "readOnly" : "write",
    readOnly: opts.readOnly,
    cwd: opts.cd,
    outDir: paths.outDir,
    resume: opts.resume,
    stallMinutes: target.stallMinutes,
    hardTimeoutMs: opts.hardTimeoutMs,
    titleEn: opts.title ?? (opts.brief ? path.basename(opts.brief) : null),
    titleAr: opts.titleAr,
    orchestrator: orchestratorCtx.orchestrator,
    orchestratorSessionId: orchestratorCtx.sessionId,
    command: {
      file: invocation.file,
      args: invocation.args,
      promptVia: target.driver.prompt.via,
      driverEnvNames: Object.keys(target.driver.env),
    },
  };
}

function buildInvocationForPaths({ opts, target, paths, brief, runId, env }) {
  return buildCheckedInvocation(target.driver, {
    mode: opts.readOnly ? "readOnly" : "write",
    model: target.model,
    effort: target.effort,
    tierArgs: target.tierArgs,
    sessionId: opts.resume,
    cwd: opts.cd,
    logFile: target.driver.logArgs ? paths.workerLog : null,
    lastMessageFile: target.driver.lastMessageArgs ? paths.lastMessage : null,
    prompt: brief,
    runId,
    env,
  });
}

function reportPreSpawnUnavailable({
  err,
  opts,
  target,
  plannedPaths,
  brief,
  runId,
  startedAtMs,
  env,
  stdout,
  stderr,
}) {
  const { paths, fallbackWarning } = prepareRunDir(plannedPaths, brief, runId, env);
  if (fallbackWarning) stderr.write(`${fallbackWarning}\n`);
  const finishedAtMs = Date.now();
  const outcome = {
    status: "worker_unavailable",
    reason: "worker_unavailable",
    exitCode: EXIT_CODES.WORKER_UNAVAILABLE,
    signal: null,
    timeoutReason: null,
    error: err.message,
  };
  const result = buildResultRecord({
    runId,
    outcome,
    workerExitCode: null,
    finalMessage: "",
    touchedFiles: null,
    readOnly: opts.readOnly,
    readOnlyViolation: null,
    sessionId: null,
    workerId: target.workerId,
    tier: target.tierName,
    model: target.model,
    cwd: opts.cd,
    branch: gitCurrentBranch(opts.cd),
    startedAtMs,
    finishedAtMs,
    workerMs: 0,
    paths,
  });
  writeResultFile(paths.result, result, env);
  stdout.write(formatFinalSummary(result));
  stderr.write(`relay: ${err.message}\n`);
  return EXIT_CODES.WORKER_UNAVAILABLE;
}

function finalizeAndWriteResult({
  opts,
  target,
  runId,
  startedAtMs,
  branch,
  paths,
  excludedPaths,
  beforeGit,
  beforeFingerprint,
  execution,
  untrackedCeiling,
  runHandle,
  env,
  stdout,
}) {
  const finishedAtMs = Date.now();
  const afterGit = captureGitSnapshot(opts.cd, excludedPaths);
  const touchedFiles = diffGitSnapshots(beforeGit, afterGit, excludedPaths);
  const afterFingerprint = opts.readOnly
    ? captureWorktreeFingerprint(opts.cd, excludedPaths)
    : null;
  const readOnlyViolation = computeReadOnlyViolation(
    opts.readOnly,
    beforeFingerprint,
    afterFingerprint,
  );

  const lastMessageOverride = readLastMessageFile(
    paths.lastMessage,
    target.driver.lastMessageArgs !== null,
  );
  const finalMessage = lastMessageOverride ?? execution.parsed.finalMessage;

  const outcome = classifyOutcome({
    abortedSignal: execution.abortedSignal,
    spawnError: execution.spawnError,
    timeoutReason: execution.timeoutReason,
    parsedFailure: execution.parsed.failure,
    readOnly: opts.readOnly,
    readOnlyViolation,
    workerExitCode: execution.workerExitCode,
    workerSignal: execution.workerSignal,
    finalMessage,
    touchedFiles,
    stallMinutes: target.stallMinutes,
    timeoutArg: opts.timeout,
    untrackedCeiling,
  });

  if (execution.survivingWorkerPid !== null) {
    outcome.error += `; the worker (PID ${execution.survivingWorkerPid}) could not be ended and may still be running`;
  }

  const result = buildResultRecord({
    runId,
    outcome,
    workerExitCode: execution.workerExitCode,
    finalMessage,
    touchedFiles,
    readOnly: opts.readOnly,
    readOnlyViolation,
    sessionId: execution.parsed.sessionId,
    workerId: target.workerId,
    tier: target.tierName,
    model: target.model,
    cwd: opts.cd,
    branch,
    startedAtMs,
    finishedAtMs,
    workerMs: execution.workerExitedAtMs - execution.spawnedAt,
    paths,
  });

  writeResultFile(paths.result, result, env);
  if (runHandle) {
    const recordStatus = outcome.status === "worker_unavailable" ? "failed" : outcome.status;
    safeRecordCall(() =>
      runHandle.finish({
        status: recordStatus,
        exitCode: result.exitCode,
        timeoutReason: result.timeoutReason,
        finishedAt: finishedAtMs,
      }),
    );
  }

  stdout.write(formatFinalSummary(result));
  return result.exitCode;
}

async function dispatchPreparedRun({
  opts,
  target,
  orchestratorCtx,
  plannedPaths,
  brief,
  runId,
  startedAtMs,
  initialInvocation,
  env,
  stdout,
  stderr,
}) {
  const { paths, fallbackWarning } = prepareRunDir(plannedPaths, brief, runId, env);
  if (fallbackWarning) stderr.write(`${fallbackWarning}\n`);

  const invocation =
    paths.outDir === plannedPaths.outDir
      ? initialInvocation
      : buildInvocationForPaths({ opts, target, paths, brief, runId, env });

  const excludedPaths = listRelayArtifactPaths(paths);
  const branch = gitCurrentBranch(opts.cd);
  const beforeGit = captureGitSnapshot(opts.cd, excludedPaths);
  const beforeFingerprint = opts.readOnly
    ? captureWorktreeFingerprint(opts.cd, excludedPaths)
    : null;
  const titleEn = opts.title ?? (opts.brief ? path.basename(opts.brief) : null);

  const runHandle = createRelayRunRecord(
    {
      runId,
      orchestrator: orchestratorCtx.orchestrator,
      sessionId: orchestratorCtx.sessionId,
      workerId: target.workerId,
      tier: target.tierName,
      model: target.model,
      titleEn,
      titleAr: opts.titleAr,
      cwd: opts.cd,
      branch,
      outDir: paths.outDir,
      readOnly: opts.readOnly,
      relayPid: process.pid,
      startedAt: startedAtMs,
      lastActivityAt: startedAtMs,
      stallMinutes: target.stallMinutes,
      hardTimeoutMs: opts.hardTimeoutMs,
      status: "running",
    },
    env,
    stderr,
  );

  const cancelSweep = startStartupSweep({ env, ownRunId: runId });
  const { effectiveHardTimeoutMs, untrackedCeiling } = resolveEffectiveHardTimeoutMs(
    opts.hardTimeoutMs,
    Boolean(runHandle),
  );

  try {
    const execution = await executeWorker({
      driver: target.driver,
      invocation,
      cwd: opts.cd,
      paths,
      runHandle,
      runId,
      startedAtMs,
      stallMinutes: target.stallMinutes,
      effectiveHardTimeoutMs,
      onStopAuxiliary: cancelSweep,
      stderr,
    });

    return finalizeAndWriteResult({
      opts,
      target,
      runId,
      startedAtMs,
      branch,
      paths,
      excludedPaths,
      beforeGit,
      beforeFingerprint,
      execution,
      untrackedCeiling,
      runHandle,
      env,
      stdout,
    });
  } catch (err) {
    if (runHandle) {
      safeRecordCall(() => runHandle.finish({ status: "failed", exitCode: EXIT_CODES.FAILED }));
    }
    throw err;
  } finally {
    cancelSweep();
  }
}

function handleCliError(err, stderr) {
  if (err instanceof RelayUsageError || err instanceof RelayUnavailableError) {
    stderr.write(`relay: ${err.message}\n`);
    return err.exitCode;
  }
  if (err?.code === "ERR_TEST_GUARD_REAL_HOME") {
    stderr.write(`relay: ${err.message}\n`);
    return EXIT_CODES.USAGE;
  }
  stderr.write(`relay: ${err?.message || String(err)}\n`);
  return EXIT_CODES.FAILED;
}

export async function runRelayCli(argv, runtime = {}) {
  const env = runtime.env ?? process.env;
  const cwd = runtime.cwd ?? process.cwd();
  const stdout = runtime.stdout ?? process.stdout;
  const stderr = runtime.stderr ?? process.stderr;

  try {
    const opts = parseRelayArgs(argv, cwd);
    if (opts.help) {
      stdout.write(HELP_TEXT);
      return EXIT_CODES.COMPLETED;
    }

    validateWorkingDirectory(opts.cd);
    validateOutDir(opts.outDir, opts.cd);
    const orchestrators = loadOrchestrators();
    enforcePreRunGuards(opts, env, orchestrators);
    const brief = readBriefContent(opts, runtime.io);

    const { config } = loadValidatedConfig(env);
    const target = resolveDispatchTarget(opts, config, env);
    for (const notice of target.notices) {
      stderr.write(`${notice}\n`);
    }

    const startedAtMs = Date.now();
    const runId = generateRunId(startedAtMs);
    const plannedPaths = planRunPaths(opts, runId, env);
    const orchestratorCtx = detectOrchestratorContext(env, orchestrators);

    let invocation;
    try {
      invocation = buildInvocationForPaths({ opts, target, paths: plannedPaths, brief, runId, env });
    } catch (err) {
      if (err instanceof RelayUnavailableError && !opts.dryRun) {
        return reportPreSpawnUnavailable({
          err,
          opts,
          target,
          plannedPaths,
          brief,
          runId,
          startedAtMs,
          env,
          stdout,
          stderr,
        });
      }
      throw err;
    }

    if (opts.dryRun) {
      const payload = buildDryRunPayload({ opts, target, orchestratorCtx, paths: plannedPaths, invocation });
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return EXIT_CODES.COMPLETED;
    }

    return await dispatchPreparedRun({
      opts,
      target,
      orchestratorCtx,
      plannedPaths,
      brief,
      runId,
      startedAtMs,
      initialInvocation: invocation,
      env,
      stdout,
      stderr,
    });
  } catch (err) {
    return handleCliError(err, stderr);
  }
}
