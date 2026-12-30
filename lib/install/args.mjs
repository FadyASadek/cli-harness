import path from "node:path";
import { parseArgs } from "node:util";

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const CLI_OPTIONS = {
  orchestrators: { type: "string" },
  worker: { type: "string" },
  preset: { type: "string" },
  "generic-file": { type: "string" },
  home: { type: "string" },
  "dry-run": { type: "boolean", default: false },
  check: { type: "boolean", default: false },
  yes: { type: "boolean", default: false },
  "allow-codex-rules": { type: "boolean", default: false },
  "force-policy": { type: "boolean", default: false },
  "force-config": { type: "boolean", default: false },
  "force-skills": { type: "boolean", default: false },
  uninstall: { type: "boolean", default: false },
  help: { type: "boolean", default: false },
};

export function makeUsageError(message) {
  const err = new Error(message);
  err.code = "ERR_USAGE";
  err.exitCode = 2;
  return err;
}

function validateNonEmptyString(value, flagName) {
  if (value === undefined) return null;
  if (typeof value !== "string" || value.trim().length === 0 || CONTROL_CHAR_RE.test(value)) {
    throw makeUsageError(`Option --${flagName} requires a non-empty value without control characters.`);
  }
  return value.trim();
}

function parseOrchestratorsList(rawValue) {
  if (rawValue === null) return null;
  const parts = rawValue.split(",");
  const ids = [];
  const seen = new Set();
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      throw makeUsageError(`Option --orchestrators contains an empty entry: "${rawValue}"`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      ids.push(trimmed);
    }
  }
  return ids;
}

function validateModeCombinations(parsed) {
  if (parsed.check && parsed.uninstall) {
    throw makeUsageError("Options --check and --uninstall cannot be used together.");
  }
  if (parsed.check && parsed.dryRun) {
    throw makeUsageError("Options --check and --dry-run cannot be used together.");
  }
  if (parsed.check && (parsed.forcePolicy || parsed.forceConfig || parsed.forceSkills)) {
    throw makeUsageError("Option --check cannot be combined with --force-* flags.");
  }
  if (parsed.uninstall && (parsed.preset || parsed.worker || parsed.allowCodexRules || parsed.genericFile)) {
    throw makeUsageError(
      "Option --uninstall cannot be combined with --preset, --worker, --generic-file, or --allow-codex-rules.",
    );
  }
}

export function parseInstallArgs(argv) {
  let raw;
  try {
    raw = parseArgs({
      args: argv,
      options: CLI_OPTIONS,
      strict: true,
      allowPositionals: false,
    });
  } catch (err) {
    throw makeUsageError(`Invalid arguments: ${err.message}`);
  }

  const values = raw.values;
  const parsed = {
    orchestrators: parseOrchestratorsList(validateNonEmptyString(values.orchestrators, "orchestrators")),
    worker: validateNonEmptyString(values.worker, "worker"),
    preset: validateNonEmptyString(values.preset, "preset"),
    genericFile: validateNonEmptyString(values["generic-file"], "generic-file"),
    home: validateNonEmptyString(values.home, "home"),
    dryRun: Boolean(values["dry-run"]),
    check: Boolean(values.check),
    yes: Boolean(values.yes),
    allowCodexRules: Boolean(values["allow-codex-rules"]),
    forcePolicy: Boolean(values["force-policy"]),
    forceConfig: Boolean(values["force-config"]),
    forceSkills: Boolean(values["force-skills"]),
    uninstall: Boolean(values.uninstall),
    help: Boolean(values.help),
  };

  if (!parsed.help) {
    validateModeCombinations(parsed);
  }
  return parsed;
}

export function deriveInstallEnv(baseEnv = process.env, homeOverride = null) {
  const nextEnv = { ...baseEnv };
  if (homeOverride !== null && homeOverride !== undefined) {
    nextEnv.CLI_HARNESS_USER_HOME = path.resolve(homeOverride);
    delete nextEnv.CLI_HARNESS_HOME;
  }
  return nextEnv;
}

export function formatHelpText() {
  return [
    "Usage: node install.mjs [options]",
    "",
    "Install, upgrade, check, or uninstall CLi-Harness.",
    "",
    "Options:",
    "  --orchestrators <a,b>  Comma-separated orchestrator IDs (claude-code, codex, opencode, generic)",
    "  --worker <id>          Default worker CLI ID (e.g. opencode, claude, codex, agy)",
    "  --preset <id>          Tier preset ID (anthropic, openai, gemini, opencode-deepseek, local)",
    "  --generic-file <path>  Markdown instruction file path when using the generic orchestrator",
    "  --home <dir>           Override the user home directory for every installed path",
    "  --dry-run              Print the exact plan and touch nothing (creates no folders)",
    "  --check                Verify installed files and blocks for drift (exits 1 on drift)",
    "  --yes                  Apply without interactive confirmation (required without a TTY)",
    "  --allow-codex-rules    Allow writing Codex sandbox rules non-interactively",
    "  --force-policy         Overwrite hand-edited policy/rules blocks (or remove on uninstall)",
    "  --force-config         Overwrite existing config.json (or remove on uninstall)",
    "  --force-skills         Overwrite foreign or locally modified skill files (or remove on uninstall)",
    "  --uninstall            Remove managed CLi-Harness files and marked blocks",
    "  --help                 Show this help message",
    "",
  ].join("\n");
}
