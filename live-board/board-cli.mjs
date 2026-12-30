#!/usr/bin/env node
import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_CONFIG, loadConfig } from "../lib/config.mjs";
import { ensurePrivateDir } from "../lib/json-store.mjs";
import { detectSession, isNestedWorker, loadOrchestrators } from "../lib/orchestrators.mjs";
import { assertWritablePath, expandHome, harnessPaths } from "../lib/paths.mjs";
import { buildSlug, isValidSlug, readSessions, writeSession } from "../lib/session-records.mjs";
import { ensureServer } from "./ensure-server.mjs";
import { normalizePathKey } from "./lib/checklist.mjs";
import { detectGitBranch } from "./lib/git-branch.mjs";
import { acquireLock, releaseLockSync } from "./lib/lock-file.mjs";
import { BOARD_APP_ID, probeBoardHealth, resolveBoardPort } from "./lib/server-health.mjs";
import { stopBoardServer } from "./lib/server-state.mjs";
import { normalizeWaitingItems, syncChecklistWaitingFile } from "./lib/waiting-sync.mjs";

const IS_WINDOWS = process.platform === "win32";
const PRIVATE_FILE_MODE = 0o600;
const VALID_STATUS_ARGS = new Set(["active", "waiting", "done"]);
const SAFE_ORCHESTRATOR_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const VALUE_FLAGS = new Set([
  "--title",
  "--title-ar",
  "--summary",
  "--summary-ar",
  "--slug",
  "--session",
  "--checklist",
  "--orchestrator",
]);
const REPEATABLE_VALUE_FLAGS = new Set(["--item"]);
const BOOLEAN_FLAGS = new Set(["--allow-nested", "--none", "--not-blocking", "--help", "-h"]);
const ALLOWED_FLAGS_BY_COMMAND = {
  open: new Set([
    "--title",
    "--title-ar",
    "--summary",
    "--summary-ar",
    "--slug",
    "--checklist",
    "--session",
    "--orchestrator",
    "--allow-nested",
    "--help",
    "-h",
  ]),
  status: new Set(["--summary", "--summary-ar", "--session", "--help", "-h"]),
  waiting: new Set(["--item", "--none", "--not-blocking", "--session", "--help", "-h"]),
  link: new Set(["--session", "--help", "-h"]),
  stop: new Set(["--help", "-h"]),
};

const HELP_TEXT = {
  main: [
    "Usage: board-cli.mjs <command> [options]",
    "",
    "Commands:",
    "  open     Register or update a board session, create its checklist, and start the board server.",
    "  status   Update a registered session status (active | waiting | done).",
    "  waiting  Sync the Waiting on you section in the session checklist and update status.",
    "  link     Print the direct board URL for the current session.",
    "  stop     Stop the local board server after verifying its state file and health.",
    "",
    'Run "board-cli.mjs <command> --help" for command options.',
  ].join("\n"),
  open: [
    "Usage: board-cli.mjs open --title <T> [options]",
    "",
    "Options:",
    "  --title <T>          Session title in English (required).",
    "  --title-ar <T>       Session title in Arabic (optional; falls back to --title in UI).",
    "  --summary <S>        Short English summary.",
    "  --summary-ar <S>     Short Arabic summary.",
    "  --slug <S>           Explicit session slug.",
    "  --checklist <F.md>   Existing .md file inside status/ or a configured statusDirs folder.",
    "  --session <ID>       Explicit session ID (overrides environment detection).",
    "  --orchestrator <ID>  Explicit orchestrator ID matching an adapter in orchestrators/.",
    "  --allow-nested       Allow opening from inside a worker process.",
    "  --help, -h           Show this help text.",
  ].join("\n"),
  status: [
    "Usage: board-cli.mjs status <active|waiting|done> [options]",
    "",
    "Options:",
    "  --summary <S>        Updated English summary.",
    "  --summary-ar <S>     Updated Arabic summary.",
    "  --session <ID>       Explicit session ID (overrides environment detection).",
    "  --help, -h           Show this help text.",
  ].join("\n"),
  waiting: [
    "Usage: board-cli.mjs waiting (--item <text> ... [--not-blocking] | --none) [options]",
    "",
    "Options:",
    "  --item <text>        Question or decision waiting on the user (repeatable).",
    "  --not-blocking       Keep or set status to active instead of waiting.",
    "  --none               Clear Waiting on you items (- None) and return waiting status to active.",
    "  --session <ID>       Explicit session ID (overrides environment detection).",
    "  --help, -h           Show this help text.",
  ].join("\n"),
  link: [
    "Usage: board-cli.mjs link [--session <ID>]",
    "",
    "Options:",
    "  --session <ID>       Explicit session ID (overrides environment detection).",
    "  --help, -h           Show this help text.",
  ].join("\n"),
  stop: [
    "Usage: board-cli.mjs stop",
    "",
    "Stops the local board server only when its PID and startId match board-server.json",
    "and /api/health confirms the running process is this board server.",
  ].join("\n"),
};

function parseCommandArgs(argv) {
  const positionals = [];
  const options = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "-h" || token === "--help") {
      options["--help"] = true;
      continue;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }

    const eqIndex = token.indexOf("=");
    const flag = eqIndex === -1 ? token : token.slice(0, eqIndex);

    if (BOOLEAN_FLAGS.has(flag)) {
      if (eqIndex !== -1) throw new Error(`Flag ${flag} does not take a value.`);
      options[flag] = true;
      continue;
    }

    const isRepeatable = REPEATABLE_VALUE_FLAGS.has(flag);
    if (!VALUE_FLAGS.has(flag) && !isRepeatable) {
      throw new Error(`Unknown flag: ${flag}`);
    }

    let flagValue;
    if (eqIndex !== -1) {
      flagValue = token.slice(eqIndex + 1);
    } else {
      if (index + 1 >= argv.length) {
        throw new Error(`Missing value for ${flag}`);
      }
      index += 1;
      flagValue = argv[index];
    }

    if (isRepeatable) {
      if (!Array.isArray(options[flag])) options[flag] = [];
      options[flag].push(flagValue);
    } else {
      options[flag] = flagValue;
    }
  }

  return { positionals, options };
}

function assertAllowedFlags(command, options) {
  const allowed = ALLOWED_FLAGS_BY_COMMAND[command];
  for (const flag of Object.keys(options)) {
    if (!allowed.has(flag)) {
      throw new Error(`Flag ${flag} is not valid for "${command}".`);
    }
  }
}

function resolveSafeChildPath(dirPath, fileName) {
  const resolvedDir = resolve(dirPath);
  const candidate = resolve(resolvedDir, fileName);
  if (dirname(candidate) !== resolvedDir) {
    throw new RangeError(`Unsafe path escapes directory: ${fileName}`);
  }
  return candidate;
}

function loadStatusDirsSafe(env) {
  try {
    const { config } = loadConfig(env);
    return config.board.statusDirs.map((rawDir) => resolve(expandHome(rawDir, env)));
  } catch (err) {
    if (err?.code === "ERR_INVALID_CONFIG") return [...DEFAULT_CONFIG.board.statusDirs];
    throw err;
  }
}

function collectAllowedChecklistDirs(env) {
  const candidates = [harnessPaths(env).status, ...loadStatusDirsSafe(env)];
  const allowed = new Set();
  for (const dirPath of candidates) {
    try {
      const realDir = fs.realpathSync.native(dirPath);
      if (fs.statSync(realDir).isDirectory()) {
        allowed.add(normalizePathKey(realDir));
      }
    } catch {
      // Missing status directory cannot hold an existing checklist file.
    }
  }
  return allowed;
}

function validateExplicitChecklistPath(rawPath, { cwd, env }) {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed) {
    throw new Error("Invalid --checklist value: path cannot be empty.");
  }

  const resolvedInput = resolve(cwd, trimmed);
  if (!resolvedInput.toLowerCase().endsWith(".md")) {
    throw new Error(`Checklist file must end in .md: ${rawPath}`);
  }

  let realFile;
  try {
    realFile = fs.realpathSync.native(resolvedInput);
  } catch {
    throw new Error(`Checklist file does not exist: ${rawPath}`);
  }

  let stat;
  try {
    stat = fs.statSync(realFile);
  } catch {
    throw new Error(`Checklist file does not exist: ${rawPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Checklist path is not a file: ${rawPath}`);
  }
  if (!realFile.toLowerCase().endsWith(".md")) {
    throw new Error(`Checklist file must end in .md: ${rawPath}`);
  }

  const allowedDirs = collectAllowedChecklistDirs(env);
  const realParent = normalizePathKey(dirname(realFile));
  if (!allowedDirs.has(realParent)) {
    throw new Error(
      `Checklist file must lie directly in the board status folder or a configured statusDirs folder: ${rawPath}`,
    );
  }
  return realFile;
}

function parseExplicitOrchestrator(options) {
  if (!("--orchestrator" in options)) return null;
  const raw = typeof options["--orchestrator"] === "string" ? options["--orchestrator"].trim() : "";
  if (!raw || !SAFE_ORCHESTRATOR_RE.test(raw)) {
    throw new Error(`Invalid --orchestrator value: "${options["--orchestrator"]}".`);
  }
  return raw;
}

function resolveTargetSession(options, env, orchestrators) {
  const explicitOrchestrator = parseExplicitOrchestrator(options);
  const envSession = detectSession(env, orchestrators);
  const explicitSession = typeof options["--session"] === "string" ? options["--session"].trim() : "";

  if (explicitSession) {
    const matchedEnvOrch = envSession && envSession.sessionId === explicitSession ? envSession.orchestrator : null;
    return {
      sessionId: explicitSession,
      orchestrator: explicitOrchestrator ?? matchedEnvOrch ?? "generic",
      orchestratorExplicit: explicitOrchestrator !== null,
    };
  }
  if (envSession) {
    return {
      sessionId: envSession.sessionId,
      orchestrator: explicitOrchestrator ?? envSession.orchestrator,
      orchestratorExplicit: explicitOrchestrator !== null,
    };
  }
  throw new Error("No session ID found in orchestrator environment variables. Pass --session <id> to specify one.");
}

function allocateSessionSlug(baseSlug, existingRecords, sessionsDir) {
  const taken = new Set(existingRecords.map((record) => record.slug.toLowerCase()));
  let candidate = baseSlug;
  let suffix = 2;
  while (taken.has(candidate.toLowerCase()) || fs.existsSync(resolveSafeChildPath(sessionsDir, `${candidate}.json`))) {
    candidate = `${baseSlug}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function createChecklistOnce(checklistPath, titleEn, env) {
  assertWritablePath(checklistPath, env);
  ensurePrivateDir(dirname(checklistPath), { env });
  let fd;
  try {
    fd = fs.openSync(checklistPath, "wx", PRIVATE_FILE_MODE);
  } catch (err) {
    if (err?.code === "EEXIST") return false;
    throw err;
  }
  try {
    const escapedTitle = titleEn.replace(/[\r\n]+/g, " ").trim();
    const escapedSession = escapedTitle.replaceAll('"', "'");
    const template = `# ${escapedTitle}\n\n- Session: "${escapedSession}"\n\n## Waiting on you\n- None\n`;
    fs.writeFileSync(fd, template, "utf8");
    if (!IS_WINDOWS) {
      fs.fchmodSync(fd, PRIVATE_FILE_MODE);
    }
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

function validateOpenFlags(options, { cwd, env }) {
  const titleEn = typeof options["--title"] === "string" ? options["--title"].trim() : "";
  if (!titleEn) {
    throw new Error("Usage: board-cli.mjs open --title <T> [--title-ar <T>] [--summary <S>] [--summary-ar <S>] [--slug <S>] [--checklist <F.md>]");
  }

  const rawTitleAr = "--title-ar" in options ? String(options["--title-ar"]).trim() : undefined;
  const titleAr = rawTitleAr === undefined ? undefined : rawTitleAr || null;

  const paths = harnessPaths(env);
  const explicitSlug = options["--slug"];
  if (explicitSlug !== undefined) {
    if (!isValidSlug(explicitSlug)) {
      throw new Error(
        `Invalid --slug value: "${explicitSlug}". Use letters, numbers, dots, underscores, or hyphens without path separators.`,
      );
    }
    resolveSafeChildPath(paths.sessions, `${explicitSlug}.json`);
    resolveSafeChildPath(paths.status, `${explicitSlug}.md`);
  }

  const explicitChecklistPath =
    "--checklist" in options ? validateExplicitChecklistPath(options["--checklist"], { cwd, env }) : null;

  return { titleEn, titleAr, explicitSlug, explicitChecklistPath };
}

function buildBoardSessionUrl(baseUrl, slug) {
  return slug ? `${baseUrl}/?session=${encodeURIComponent(slug)}` : baseUrl;
}

function upsertSessionRecord(input) {
  const {
    env,
    sessionId,
    orchestrator,
    orchestratorExplicit,
    titleEn,
    titleAr,
    explicitSlug,
    explicitChecklistPath,
    options,
    cwd,
    branch,
    now,
  } = input;

  const paths = harnessPaths(env);
  const existingRecords = readSessions(env);
  const existing = existingRecords.find((record) => record.sessionId === sessionId);

  const slug = existing
    ? existing.slug
    : allocateSessionSlug(explicitSlug || buildSlug(cwd, titleEn), existingRecords, paths.sessions);

  const keptChecklistPath =
    typeof existing?.checklistPath === "string" && existing.checklistPath ? existing.checklistPath : null;
  const shouldCreateDefaultChecklist = !explicitChecklistPath && !keptChecklistPath;
  const checklistPath = explicitChecklistPath || keptChecklistPath || resolveSafeChildPath(paths.status, `${slug}.md`);

  const finalOrchestrator = orchestratorExplicit
    ? orchestrator
    : existing && existing.orchestrator !== "generic"
      ? existing.orchestrator
      : orchestrator;

  writeSession(
    {
      slug,
      orchestrator: finalOrchestrator,
      sessionId,
      titleEn,
      titleAr: titleAr !== undefined ? titleAr : (existing?.titleAr ?? null),
      summaryEn: "--summary" in options ? options["--summary"] : (existing?.summaryEn ?? ""),
      summaryAr: "--summary-ar" in options ? options["--summary-ar"] : (existing?.summaryAr ?? ""),
      cwd,
      branch,
      status: existing?.status || "active",
      checklistPath,
      startedAt: existing?.startedAt ?? now,
      updatedAt: now,
    },
    env,
  );

  if (shouldCreateDefaultChecklist) {
    createChecklistOnce(checklistPath, titleEn, env);
  }
  return { slug, checklistPath };
}

async function runOpenCommand(positionals, options, ctx) {
  if (options["--help"]) {
    ctx.stdout.write(`${HELP_TEXT.open}\n`);
    return 0;
  }
  if (positionals.length > 0) {
    throw new Error(`Unexpected argument for open: ${positionals[0]}`);
  }
  assertAllowedFlags("open", options);

  const orchestrators = loadOrchestrators();
  if (!options["--allow-nested"] && isNestedWorker(ctx.env, orchestrators)) {
    ctx.stderr.write(
      "Refusing to open a board session from inside a nested worker. Pass --allow-nested to override.\n",
    );
    return 2;
  }

  const { titleEn, titleAr, explicitSlug, explicitChecklistPath } = validateOpenFlags(options, {
    cwd: ctx.cwd,
    env: ctx.env,
  });
  const { sessionId, orchestrator, orchestratorExplicit } = resolveTargetSession(options, ctx.env, orchestrators);
  const branch = detectGitBranch(ctx.cwd);

  const sessionsDir = harnessPaths(ctx.env).sessions;
  const lock = await acquireLock(join(sessionsDir, ".sessions.lock"), {
    waitMs: 5_000,
    staleMs: 30_000,
    env: ctx.env,
  });
  if (!lock) throw new Error("Timed out waiting for session store lock.");

  let opened;
  try {
    opened = upsertSessionRecord({
      env: ctx.env,
      sessionId,
      orchestrator,
      orchestratorExplicit,
      titleEn,
      titleAr,
      explicitSlug,
      explicitChecklistPath,
      options,
      cwd: ctx.cwd,
      branch,
      now: ctx.now(),
    });
  } finally {
    releaseLockSync(lock);
  }

  const serverInfo = await ctx.startServer({ env: ctx.env });
  const directUrl = buildBoardSessionUrl(serverInfo.url, opened.slug);
  ctx.stdout.write(`Board: ${directUrl}\nChecklist: ${opened.checklistPath}\n`);
  return 0;
}

async function runStatusCommand(positionals, options, ctx) {
  if (options["--help"]) {
    ctx.stdout.write(`${HELP_TEXT.status}\n`);
    return 0;
  }
  assertAllowedFlags("status", options);
  const nextStatus = positionals[0];
  if (positionals.length !== 1 || !VALID_STATUS_ARGS.has(nextStatus)) {
    throw new Error("Usage: board-cli.mjs status active|waiting|done [--summary <S>] [--summary-ar <S>]");
  }

  const orchestrators = loadOrchestrators();
  const { sessionId } = resolveTargetSession(options, ctx.env, orchestrators);
  const sessionsDir = harnessPaths(ctx.env).sessions;
  if (!fs.existsSync(sessionsDir)) {
    throw new Error(`No open board session found for sessionId "${sessionId}". Run "board-cli.mjs open" first.`);
  }

  const lock = await acquireLock(join(sessionsDir, ".sessions.lock"), {
    waitMs: 5_000,
    staleMs: 30_000,
    env: ctx.env,
  });
  if (!lock) throw new Error("Timed out waiting for session store lock.");

  let updatedSlug;
  try {
    const existing = readSessions(ctx.env).find((record) => record.sessionId === sessionId);
    if (!existing) {
      throw new Error(`No open board session found for sessionId "${sessionId}". Run "board-cli.mjs open" first.`);
    }
    updatedSlug = existing.slug;
    writeSession(
      {
        ...existing,
        status: nextStatus,
        summaryEn: "--summary" in options ? options["--summary"] : existing.summaryEn,
        summaryAr: "--summary-ar" in options ? options["--summary-ar"] : existing.summaryAr,
        branch: detectGitBranch(ctx.cwd) ?? existing.branch ?? null,
        updatedAt: ctx.now(),
      },
      ctx.env,
    );
  } finally {
    releaseLockSync(lock);
  }

  ctx.stdout.write(`Status updated: ${updatedSlug} -> ${nextStatus}\n`);
  return 0;
}

function validateWaitingFlags(positionals, options) {
  if (positionals.length > 0) {
    throw new Error(`Unexpected argument for waiting: ${positionals[0]}`);
  }
  assertAllowedFlags("waiting", options);

  const hasNone = Boolean(options["--none"]);
  const hasItems = Array.isArray(options["--item"]) && options["--item"].length > 0;
  const notBlocking = Boolean(options["--not-blocking"]);

  if (hasNone && hasItems) throw new Error("Cannot combine --none with --item.");
  if (!hasNone && !hasItems) {
    throw new Error("Usage: board-cli.mjs waiting (--item <question> ... [--not-blocking] | --none)");
  }
  if (hasNone && notBlocking) throw new Error("Cannot combine --none with --not-blocking.");

  return {
    items: hasNone ? [] : normalizeWaitingItems(options["--item"]),
    hasNone,
    notBlocking,
  };
}

function resolveWaitingNextStatus(currentStatus, { hasNone, notBlocking }) {
  if (hasNone) return currentStatus === "waiting" ? "active" : currentStatus;
  return notBlocking ? "active" : "waiting";
}

async function runWaitingCommand(positionals, options, ctx) {
  if (options["--help"]) {
    ctx.stdout.write(`${HELP_TEXT.waiting}\n`);
    return 0;
  }
  const { items, hasNone, notBlocking } = validateWaitingFlags(positionals, options);
  const orchestrators = loadOrchestrators();
  const { sessionId } = resolveTargetSession(options, ctx.env, orchestrators);

  const paths = harnessPaths(ctx.env);
  if (!fs.existsSync(paths.sessions)) {
    throw new Error(`No open board session found for sessionId "${sessionId}". Run "board-cli.mjs open" first.`);
  }
  const initialRecord = readSessions(ctx.env).find((record) => record.sessionId === sessionId);
  if (!initialRecord) {
    throw new Error(`No open board session found for sessionId "${sessionId}". Run "board-cli.mjs open" first.`);
  }

  const storedPath =
    typeof initialRecord.checklistPath === "string" && initialRecord.checklistPath
      ? initialRecord.checklistPath
      : resolveSafeChildPath(paths.status, `${initialRecord.slug}.md`);

  const realChecklistPath = validateExplicitChecklistPath(storedPath, { cwd: ctx.cwd, env: ctx.env });

  // Sync checklist under its own file lock without holding the board-wide session lock.
  await syncChecklistWaitingFile(realChecklistPath, items, { env: ctx.env });

  const lock = await acquireLock(join(paths.sessions, ".sessions.lock"), {
    waitMs: 5_000,
    staleMs: 30_000,
    env: ctx.env,
  });
  if (!lock) throw new Error("Timed out waiting for session store lock.");

  let updatedSlug;
  let nextStatus;
  try {
    const freshRecord = readSessions(ctx.env).find((record) => record.sessionId === sessionId);
    if (!freshRecord) {
      throw new Error(`No open board session found for sessionId "${sessionId}". Run "board-cli.mjs open" first.`);
    }
    updatedSlug = freshRecord.slug;
    nextStatus = resolveWaitingNextStatus(freshRecord.status, { hasNone, notBlocking });
    writeSession({ ...freshRecord, status: nextStatus, updatedAt: ctx.now() }, ctx.env);
  } finally {
    releaseLockSync(lock);
  }

  ctx.stdout.write(
    `Waiting synced: ${updatedSlug} (${items.length} item${items.length === 1 ? "" : "s"}, status: ${nextStatus})\n`,
  );
  return 0;
}

function runLinkCommand(positionals, options, ctx) {
  if (options["--help"]) {
    ctx.stdout.write(`${HELP_TEXT.link}\n`);
    return 0;
  }
  if (positionals.length > 0) {
    throw new Error(`Unexpected argument for link: ${positionals[0]}`);
  }
  assertAllowedFlags("link", options);
  const port = resolveBoardPort(ctx.env);
  const baseUrl = `http://127.0.0.1:${port}`;

  const explicitSession = typeof options["--session"] === "string" ? options["--session"].trim() : "";
  const sessionId = explicitSession || detectSession(ctx.env, loadOrchestrators())?.sessionId || null;
  const registered = sessionId
    ? readSessions(ctx.env).find((record) => record.sessionId === sessionId)
    : null;

  ctx.stdout.write(`${buildBoardSessionUrl(baseUrl, registered?.slug ?? null)}\n`);
  return 0;
}

async function runStopCommand(positionals, options, ctx) {
  if (options["--help"]) {
    ctx.stdout.write(`${HELP_TEXT.stop}\n`);
    return 0;
  }
  if (positionals.length > 0) {
    throw new Error(`Unexpected argument for stop: ${positionals[0]}`);
  }
  assertAllowedFlags("stop", options);

  const outcome = await stopBoardServer({ env: ctx.env });
  if (outcome.stopped) {
    ctx.stdout.write(`Stopped board server (pid ${outcome.pid}, port ${outcome.port})\n`);
    return 0;
  }
  if (outcome.reason === "not_running") {
    ctx.stdout.write("Board server is not running.\n");
    return 0;
  }
  if (outcome.reason === "no_state_file") {
    const port = resolveBoardPort(ctx.env);
    if (port > 0) {
      const probe = await probeBoardHealth(port);
      if (probe.status === BOARD_APP_ID) {
        ctx.stderr.write(`Refusing to stop board server on port ${port}: state file is missing or corrupt.\n`);
        return 1;
      }
    }
    ctx.stdout.write("Board server is not running.\n");
    return 0;
  }

  ctx.stderr.write(`Refusing to stop board server (${outcome.reason}).\n`);
  return 1;
}

export async function runBoardCli(argv, overrides = {}) {
  const ctx = {
    env: process.env,
    cwd: process.cwd(),
    startServer: ensureServer,
    now: () => Date.now(),
    stdout: process.stdout,
    stderr: process.stderr,
    ...overrides,
  };

  const [command, ...rest] = argv;
  if (!command) {
    ctx.stderr.write(`${HELP_TEXT.main}\n`);
    return 1;
  }
  if (command === "--help" || command === "-h" || command === "help") {
    ctx.stdout.write(`${HELP_TEXT.main}\n`);
    return 0;
  }

  try {
    const { positionals, options } = parseCommandArgs(rest);
    if (command === "open") return await runOpenCommand(positionals, options, ctx);
    if (command === "status") return await runStatusCommand(positionals, options, ctx);
    if (command === "waiting") return await runWaitingCommand(positionals, options, ctx);
    if (command === "link") return runLinkCommand(positionals, options, ctx);
    if (command === "stop") return await runStopCommand(positionals, options, ctx);
    ctx.stderr.write(`Unknown command: ${command}. Expected open, status, waiting, link, or stop.\n`);
    return 1;
  } catch (err) {
    ctx.stderr.write(`${err?.message || String(err)}\n`);
    return 1;
  }
}

function isExecutedDirectly(metaUrl) {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(metaUrl)).toLowerCase();
}

if (isExecutedDirectly(import.meta.url)) {
  void runBoardCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
