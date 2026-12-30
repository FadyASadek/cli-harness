import fs from "node:fs";
import path from "node:path";

import { parseDuration } from "../duration.mjs";
import { canonicalPath, isSameOrInside } from "./path-scope.mjs";

export const EXIT_CODES = Object.freeze({
  COMPLETED: 0,
  FAILED: 1,
  USAGE: 2,
  TIMEOUT: 3,
  WORKER_UNAVAILABLE: 4,
});

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const STALL_MINUTES_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

export class RelayUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "RelayUsageError";
    this.exitCode = EXIT_CODES.USAGE;
  }
}

export class RelayUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "RelayUnavailableError";
    this.exitCode = EXIT_CODES.WORKER_UNAVAILABLE;
  }
}

export const HELP_TEXT = [
  "Usage:",
  "  node bin/relay.mjs --brief <file> [options]",
  "  cat brief.txt | node bin/relay.mjs [options]",
  "",
  "Dispatch a brief to a configured worker CLI, watch activity, and write result.json.",
  "The relay never commits, never installs, and never makes network calls.",
  "",
  "Options:",
  "  --brief <file>      Path to brief file (reads piped stdin when omitted).",
  "  --cd <dir>          Working directory for the worker (default: current directory).",
  "  --tier <name>       Config tier to use: strong, standard, reviewer, fast (default: standard).",
  "  --model <id>        Override the model selected by the tier.",
  "  --worker <id>       Override the worker selected by config/tier (ignores tier model/args unless --model is set).",
  "  --out-dir <dir>     Output directory for artifacts (default: <harnessHome>/runs/<runId>).",
  "  --read-only         Run in enforced read-only mode and fail if the worktree changes.",
  "  --resume <id>       Resume an existing worker session/conversation ID.",
  "  --stall-min <n>     Awake idle minutes before ending a stalled worker (decimals allowed; 0 disables; default from config).",
  "  --timeout <dur>     Optional hard wall-clock timeout (e.g. 30m, 1h30m, 45s; no default limit).",
  "  --title <text>      English title recorded for the run (default: brief filename).",
  "  --title-ar <text>   Optional Arabic title recorded for the run.",
  "  --allow-nested      Allow running from inside a nested worker session.",
  "  --dry-run           Validate everything and print the planned invocation JSON without writing files.",
  "  -h, --help          Show this help text and exit.",
  "",
  "Exit codes:",
  "  0       Completed successfully.",
  "  1       Worker failed, matched a driver failure rule, silent no-op in write mode, or violated --read-only.",
  "  2       Usage error, invalid configuration, or guard refusal (nested worker, Codex sandbox, unsupported option).",
  "  3       Timed out (stall watchdog, explicit --timeout, or 12h untracked ceiling).",
  "  4       Worker unavailable (command missing on PATH or unparsable shim).",
  "  128+N   Aborted because the relay received signal N (SIGINT, SIGTERM, SIGHUP).",
  "",
].join("\n");

export function parseStallMinutes(raw) {
  if (typeof raw !== "string" || !STALL_MINUTES_RE.test(raw)) {
    throw new RelayUsageError(`--stall-min "${String(raw)}" must be a non-negative number of minutes (0 disables)`);
  }
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes * 60_000 > Number.MAX_SAFE_INTEGER) {
    throw new RelayUsageError(`--stall-min "${raw}" must be a non-negative number of minutes (0 disables)`);
  }
  return minutes;
}

function requireOptionValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined) {
    throw new RelayUsageError(`${flag} requires a value`);
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new RelayUsageError(`${flag} requires a non-empty value`);
  }
  if (VALUE_FLAGS.has(value) || BOOLEAN_FLAGS.has(value)) {
    throw new RelayUsageError(`${flag} requires a value, but the option ${value} follows it`);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new RelayUsageError(`${flag} must not contain control characters`);
  }
  return value;
}

function createInitialOptions(cwd) {
  return {
    help: false,
    brief: null,
    cd: path.resolve(cwd),
    tier: null,
    model: null,
    worker: null,
    outDir: null,
    readOnly: false,
    resume: null,
    stallMin: null,
    timeout: null,
    hardTimeoutMs: null,
    title: null,
    titleAr: null,
    allowNested: false,
    dryRun: false,
  };
}

function applyFlagWithValue(opts, flag, value, cwd) {
  switch (flag) {
    case "--brief":
      opts.brief = path.resolve(cwd, value);
      return true;
    case "--cd":
      opts.cd = path.resolve(cwd, value);
      return true;
    case "--tier":
      opts.tier = value;
      return true;
    case "--model":
      opts.model = value;
      return true;
    case "--worker":
      opts.worker = value;
      return true;
    case "--out-dir":
      opts.outDir = path.resolve(cwd, value);
      return true;
    case "--resume":
      opts.resume = value;
      return true;
    case "--stall-min":
      opts.stallMin = parseStallMinutes(value);
      return true;
    case "--timeout":
      opts.timeout = value;
      return true;
    case "--title":
      opts.title = value;
      return true;
    case "--title-ar":
      opts.titleAr = value;
      return true;
    default:
      return false;
  }
}

function applyBooleanFlag(opts, flag) {
  switch (flag) {
    case "-h":
    case "--help":
      opts.help = true;
      return true;
    case "--read-only":
      opts.readOnly = true;
      return true;
    case "--allow-nested":
      opts.allowNested = true;
      return true;
    case "--dry-run":
      opts.dryRun = true;
      return true;
    default:
      return false;
  }
}

const VALUE_FLAGS = new Set([
  "--brief",
  "--cd",
  "--tier",
  "--model",
  "--worker",
  "--out-dir",
  "--resume",
  "--stall-min",
  "--timeout",
  "--title",
  "--title-ar",
]);

const BOOLEAN_FLAGS = new Set(["-h", "--help", "--read-only", "--allow-nested", "--dry-run"]);

export function parseRelayArgs(argv, cwd = process.cwd()) {
  if (!Array.isArray(argv)) {
    throw new TypeError("parseRelayArgs expects an array of CLI arguments");
  }
  const opts = createInitialOptions(cwd);

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (applyBooleanFlag(opts, arg)) {
      if (opts.help) return opts;
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      const value = requireOptionValue(argv, index, arg);
      index += 1;
      applyFlagWithValue(opts, arg, value, cwd);
      continue;
    }
    throw new RelayUsageError(`unknown option: ${arg}`);
  }

  if (opts.timeout !== null) {
    const parsedMs = parseDuration(opts.timeout);
    if (parsedMs === null) {
      throw new RelayUsageError(
        `--timeout "${opts.timeout}" must be a positive duration such as 30s, 15m, or 2h`,
      );
    }
    opts.hardTimeoutMs = parsedMs;
  }

  return opts;
}

export function validateWorkingDirectory(workDir) {
  let stat;
  try {
    stat = fs.statSync(workDir);
  } catch (err) {
    throw new RelayUsageError(`working directory not accessible (${workDir}): ${err.message}`);
  }
  if (!stat.isDirectory()) {
    throw new RelayUsageError(`working directory is not a directory: ${workDir}`);
  }
}

export function validateOutDir(outDir, workDir) {
  if (outDir === null) return;
  // The watchdog ignores changes inside the output folder, so it must never cover the whole workspace.
  if (isSameOrInside(canonicalPath(workDir), canonicalPath(outDir))) {
    throw new RelayUsageError(`--out-dir must not be the working directory or a folder above it: ${outDir}`);
  }
}

export function readBriefContent(opts, io = {}) {
  const isTTY = io.isTTY ?? Boolean(process.stdin.isTTY);
  const readStdin = io.readStdin ?? (() => fs.readFileSync(0, "utf8"));

  let rawText;
  if (opts.brief !== null) {
    let stat;
    try {
      stat = fs.statSync(opts.brief);
    } catch {
      throw new RelayUsageError(`brief file not found: ${opts.brief}`);
    }
    if (!stat.isFile()) {
      throw new RelayUsageError(`brief path is not a regular file: ${opts.brief}`);
    }
    rawText = fs.readFileSync(opts.brief, "utf8");
  } else {
    if (isTTY) {
      throw new RelayUsageError(
        "no --brief given and stdin is a TTY; pass --brief <file> or pipe the brief on stdin",
      );
    }
    try {
      rawText = readStdin();
    } catch (err) {
      throw new RelayUsageError(`failed to read brief from stdin: ${err.message}`);
    }
  }

  if (typeof rawText !== "string" || rawText.trim().length === 0) {
    throw new RelayUsageError("empty brief (pass a non-empty --brief <file> or pipe content on stdin)");
  }
  return rawText;
}
