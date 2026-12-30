#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { harnessPaths, isMainModule } from "./lib/paths.mjs";
import { applyInstallPlan } from "./lib/install/apply.mjs";
import {
  deriveInstallEnv,
  formatHelpText,
  makeUsageError,
  parseInstallArgs,
} from "./lib/install/args.mjs";
import { checkInstall, formatCheckReport } from "./lib/install/check.mjs";
import { loadManifest } from "./lib/install/manifest.mjs";
import {
  formatPlan,
  planInstall,
  resolveInstallSelections,
  validateExplicitChoices,
} from "./lib/install/plan.mjs";
import { createPromptSession } from "./lib/install/prompt.mjs";
import { findInterruptedRuns, undoInterruptedRuns } from "./lib/install/recovery.mjs";
import { DEFAULT_SOURCE_ROOT, loadCatalog, verifySourceTree } from "./lib/install/sources.mjs";
import { formatInstallSummary, formatUninstallSummary } from "./lib/install/summary.mjs";
import { applyUninstallPlan, planUninstall } from "./lib/install/uninstall.mjs";

const INSTALL_SCRIPT_PATH = fileURLToPath(import.meta.url);

function validateCatalogSelectionsIfAvailable(args, sourceRoot, env) {
  const partialCatalog = loadCatalog(sourceRoot, env);
  const checkArgs = {
    orchestrators: partialCatalog.orchestrators.length > 0 ? args.orchestrators : null,
    worker: partialCatalog.workers.length > 0 ? args.worker : null,
    preset: partialCatalog.presets.length > 0 ? args.preset : null,
    genericFile: args.genericFile,
  };
  validateExplicitChoices(checkArgs, partialCatalog);
}

async function completeInteractiveSelections({ selections, catalog, promptSession }) {
  const next = { ...selections };

  if (next.missing.includes("orchestrators")) {
    const chosen = await promptSession.promptOrchestrators(catalog.orchestrators);
    if (!chosen) return null;
    next.orchestrators = chosen;
  }

  if (next.orchestrators.includes("generic") && !next.genericFile) {
    const chosenFile = await promptSession.promptGenericFile();
    if (!chosenFile) return null;
    next.genericFile = chosenFile;
  }

  if (next.needsConfigChoice && !next.preset && !next.workerId) {
    const chosenPresetId = await promptSession.promptPreset(catalog.presets);
    if (!chosenPresetId) return null;
    const preset = catalog.presetById.get(chosenPresetId);
    next.preset = preset;
    next.workerId = preset.worker;
  }

  next.missing = [];
  return next;
}

function assertNonInteractiveChoices(selections, args) {
  if (selections.missing.length > 0) {
    const needed = [];
    if (selections.missing.includes("orchestrators")) needed.push("--orchestrators <a,b>");
    if (selections.missing.includes("genericFile")) needed.push("--generic-file <path>");
    if (selections.missing.includes("presetOrWorker")) needed.push("--preset <id> or --worker <id>");
    throw makeUsageError(
      `Missing required options in non-interactive mode: ${needed.join(", ")}.`,
    );
  }
  if (!args.dryRun && !args.yes) {
    throw makeUsageError("Non-interactive mode requires --yes to apply changes (or use --dry-run to preview).");
  }
}

async function settleInterruptedRuns({ args, env, isTTY, stdin, stdout }) {
  const paths = harnessPaths(env);
  if (findInterruptedRuns(paths).length === 0) return true;
  stdout.write("An earlier run of the installer was interrupted before it finished.\n");
  if (args.dryRun || (!isTTY && !args.yes)) return true;

  if (!args.yes) {
    const promptSession = createPromptSession({ stdin, stdout });
    try {
      if (!(await promptSession.confirm("Undo its partial changes first?"))) {
        stdout.write("Cancelled. No changes were made.\n");
        return false;
      }
    } finally {
      promptSession.close();
    }
  }
  for (const { realPath, backupDir } of undoInterruptedRuns({ paths, env })) {
    stdout.write(`Kept ${realPath}: it changed after the interruption. The earlier version is in ${backupDir}.\n`);
  }
  stdout.write("Its partial changes were undone.\n");
  return true;
}

async function runUninstallFlow({ args, env, sourceRoot, isTTY, stdin, stdout, onWriteStep }) {
  if (!isTTY && !args.dryRun && !args.yes) {
    throw makeUsageError("Non-interactive --uninstall requires --yes (or use --dry-run to preview).");
  }
  if (!(await settleInterruptedRuns({ args, env, isTTY, stdin, stdout }))) return 0;

  const plan = planUninstall({ env, flags: args });
  if (!plan.installed) {
    stdout.write(formatUninstallSummary({ outcome: { installed: false }, installScriptPath: INSTALL_SCRIPT_PATH, homeArg: args.home }));
    return 0;
  }

  stdout.write(formatPlan(plan));
  if (args.dryRun) {
    return 0;
  }

  if (isTTY && !args.yes) {
    const promptSession = createPromptSession({ stdin, stdout });
    try {
      const ok = await promptSession.confirm("Proceed with uninstall?");
      if (!ok) {
        stdout.write("Cancelled. No changes were made.\n");
        return 0;
      }
    } finally {
      promptSession.close();
    }
  }

  const outcome = applyUninstallPlan({ plan, env, sourceRoot, onWriteStep });
  stdout.write(formatUninstallSummary({ outcome, installScriptPath: INSTALL_SCRIPT_PATH, homeArg: args.home }));
  return 0;
}

async function runCheckFlow({ args, env, sourceRoot, stdout }) {
  validateCatalogSelectionsIfAvailable(args, sourceRoot, env);
  verifySourceTree(sourceRoot);
  const catalog = loadCatalog(sourceRoot, env);
  const report = checkInstall({ sourceRoot, env, flags: args, catalog });
  stdout.write(formatCheckReport(report));
  return report.exitCode;
}

async function confirmInteractiveApply({ plan, args, isTTY, promptSession, stdout }) {
  if (isTTY && !args.yes) {
    const confirmed = await promptSession.confirm("Apply this install plan?");
    if (!confirmed) {
      stdout.write("Cancelled. No changes were made.\n");
      return { proceed: false, allowCodexRules: false };
    }
  }

  let allowCodexRules = args.allowCodexRules;
  if (plan.codexRuleItems.length > 0 && !allowCodexRules && isTTY) {
    const ruleTarget = plan.codexRuleItems[0].targetPath;
    stdout.write(
      "\nCodex sandbox rules widen Codex permissions to allow running the installed relay and board CLI outside the sandbox.\n",
    );
    allowCodexRules = await promptSession.confirm(`Apply Codex sandbox rules to ${ruleTarget}?`);
  }
  return { proceed: true, allowCodexRules };
}

async function runInstallFlow({ args, env, sourceRoot, isTTY, stdin, stdout, onWriteStep }) {
  validateCatalogSelectionsIfAvailable(args, sourceRoot, env);
  verifySourceTree(sourceRoot);
  if (!(await settleInterruptedRuns({ args, env, isTTY, stdin, stdout }))) return 0;

  const catalog = loadCatalog(sourceRoot, env);
  const paths = harnessPaths(env);
  const { manifest: existingManifest } = loadManifest(paths.manifest);
  const configExists = fs.existsSync(paths.config);

  let selections = resolveInstallSelections({ args, catalog, existingManifest, configExists });
  const promptSession = isTTY ? createPromptSession({ stdin, stdout }) : null;

  try {
    if (!isTTY) {
      assertNonInteractiveChoices(selections, args);
    } else if (selections.missing.length > 0) {
      selections = await completeInteractiveSelections({ selections, catalog, promptSession });
      if (!selections) {
        stdout.write("Cancelled. No changes were made.\n");
        return 0;
      }
    }

    const plan = planInstall({ sourceRoot, env, selections, flags: args, catalog });
    stdout.write(formatPlan(plan));
    if (args.dryRun) {
      return 0;
    }

    const approval = await confirmInteractiveApply({ plan, args, isTTY, promptSession, stdout });
    if (!approval.proceed) {
      return 0;
    }

    const outcome = applyInstallPlan({
      plan,
      env,
      allowCodexRules: approval.allowCodexRules,
      onWriteStep,
    });
    stdout.write(
      formatInstallSummary({
        outcome,
        installScriptPath: INSTALL_SCRIPT_PATH,
        homeArg: args.home,
      }),
    );
    return 0;
  } finally {
    if (promptSession) promptSession.close();
  }
}

export async function runCli(argv = process.argv.slice(2), options = {}) {
  const {
    env: baseEnv = process.env,
    sourceRoot = DEFAULT_SOURCE_ROOT,
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    isTTY = Boolean(stdin?.isTTY && stdout?.isTTY),
    onWriteStep = null,
  } = options;

  try {
    const args = parseInstallArgs(argv);
    if (args.help) {
      stdout.write(formatHelpText());
      return 0;
    }

    const env = deriveInstallEnv(baseEnv, args.home);

    if (args.check) {
      return await runCheckFlow({ args, env, sourceRoot, stdout });
    }
    if (args.uninstall) {
      return await runUninstallFlow({ args, env, sourceRoot, isTTY, stdin, stdout, onWriteStep });
    }
    return await runInstallFlow({ args, env, sourceRoot, isTTY, stdin, stdout, onWriteStep });
  } catch (err) {
    const exitCode = typeof err?.exitCode === "number" ? err.exitCode : 1;
    stderr.write(`Error: ${err?.message ?? String(err)}\n`);
    if (err?.rollbackErrors) {
      stderr.write(`Some files could not be restored: ${err.rollbackErrors.map((cause) => cause.message).join("; ")}\n`);
      stderr.write(`Their backups are in ${err.backupDir}. Run the installer again to finish the undo.\n`);
    }
    return exitCode;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await runCli();
}
