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
  buildCheckedInvocation,
  detectOrchestratorContext,
  enforcePreRunGuards,
  loadValidatedConfig,
  resolveDispatchTarget,
} from "./guards.mjs";
import { generateRunId, planRunPaths } from "./run-dir.mjs";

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
    const paths = planRunPaths(opts, runId, env);
    const orchestratorCtx = detectOrchestratorContext(env, orchestrators);

    const invocation = buildCheckedInvocation(target.driver, {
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

    if (opts.dryRun) {
      const payload = buildDryRunPayload({
        opts,
        target,
        orchestratorCtx,
        paths,
        invocation,
      });
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return EXIT_CODES.COMPLETED;
    }

    throw new RelayUsageError("dispatch execution is not wired yet");
  } catch (err) {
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
}
