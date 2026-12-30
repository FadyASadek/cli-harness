import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { harnessPaths } from "./paths.mjs";

const DRIVER_SCHEMA = "cli-harness.worker.v1";
const BUNDLED_WORKERS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "workers");
const IS_WINDOWS = process.platform === "win32";
const MAX_ARG_PROMPT_CHARS = 30_000;
const MAX_SHIM_DEPTH = 3;

const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SAFE_TOKEN_RE = /^[A-Za-z0-9][\w.:/#@+-]*$/;
const SAFE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PROMPT_DISALLOWED_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const PLACEHOLDER_RE = /\{([^{}]*)\}/g;
const ALLOWED_PLACEHOLDERS = new Set([
  "model",
  "effort",
  "cwd",
  "logFile",
  "lastMessageFile",
  "sessionId",
  "prompt",
  "runId",
]);

const ROOT_KEYS = new Set([
  "schema",
  "note",
  "id",
  "displayName",
  "command",
  "versionArgs",
  "baseArgs",
  "modelArgs",
  "effortArgs",
  "modes",
  "freshArgs",
  "resumeArgs",
  "logArgs",
  "lastMessageArgs",
  "prompt",
  "env",
  "activity",
  "output",
]);
const MODES_KEYS = new Set(["write", "readOnly"]);
const PROMPT_KEYS = new Set(["via", "args"]);
const ACTIVITY_KEYS = new Set(["ignoreLogPatterns"]);
const OUTPUT_KEYS = new Set(["format", "messages", "messageJoin", "sessionId", "failure"]);
const MESSAGE_RULE_KEYS = new Set(["where", "path"]);
const SESSION_RULE_KEYS = new Set(["from", "where", "path", "pattern"]);
const FAILURE_RULE_KEYS = new Set(["stream", "where", "notWhere", "pattern", "status", "reason"]);

const VALID_OUTPUT_FORMATS = new Set(["text", "json", "jsonl"]);
const VALID_MESSAGE_JOINS = new Set(["last", "concat"]);
const VALID_STREAMS = new Set(["stdout", "stderr", "log"]);
const VALID_FAILURE_STATUSES = new Set(["failed", "timeout"]);
const BLOCKED_SHELL_NAMES = new Set(["cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe"]);
const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);
const SHIM_EXTENSIONS = new Set([".cmd", ".bat"]);
const NPM_EXEC_PREFIX_RE =
  /^endLocal\s*&\s*goto\s+#_undefined_#\s+2>NUL\s*\|\|\s*title\s+%COMSPEC%\s*&\s*/i;
const SHELL_META_RE = /[&|<>^!`;]/;

function isPlainObject(candidate) {
  return candidate !== null && typeof candidate === "object" && !Array.isArray(candidate);
}

function checkUnknownKeys(object, allowedKeys, prefix, errors) {
  for (const key of Object.keys(object)) {
    if (!allowedKeys.has(key)) {
      errors.push({ path: prefix ? `${prefix}.${key}` : key, message: `unknown property "${key}"` });
    }
  }
}

function validateRegexString(pattern, errorPath, errors) {
  if (typeof pattern !== "string" || pattern.length === 0) {
    errors.push({ path: errorPath, message: "must be a non-empty regular expression string" });
    return;
  }
  try {
    new RegExp(pattern);
  } catch (err) {
    errors.push({ path: errorPath, message: `invalid regular expression: ${err.message}` });
  }
}

function validateArgTemplateList(list, fieldPath, promptAllowed, errors) {
  if (!Array.isArray(list)) {
    errors.push({ path: fieldPath, message: "must be an array of strings" });
    return false;
  }
  let sawPrompt = false;
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index];
    const itemPath = `${fieldPath}[${index}]`;
    if (typeof entry !== "string" || CONTROL_CHAR_RE.test(entry)) {
      errors.push({ path: itemPath, message: "must be a string without control characters" });
      continue;
    }
    PLACEHOLDER_RE.lastIndex = 0;
    let match;
    while ((match = PLACEHOLDER_RE.exec(entry)) !== null) {
      const name = match[1];
      if (!ALLOWED_PLACEHOLDERS.has(name)) {
        errors.push({ path: itemPath, message: `unknown placeholder "{${name}}"` });
      } else if (name === "prompt") {
        sawPrompt = true;
        if (!promptAllowed) {
          errors.push({ path: itemPath, message: 'placeholder "{prompt}" is only allowed in prompt.args when prompt.via is "arg"' });
        }
      }
    }
  }
  return sawPrompt;
}

function validateNullableArgList(value, fieldPath, errors) {
  if (value === null) return;
  validateArgTemplateList(value, fieldPath, false, errors);
}

function validateWhereObject(where, fieldPath, errors) {
  if (!isPlainObject(where)) {
    errors.push({ path: fieldPath, message: "must be an object" });
    return;
  }
  for (const [key, expected] of Object.entries(where)) {
    if (key.trim().length === 0) {
      errors.push({ path: fieldPath, message: "where keys must be non-empty" });
    } else if (expected !== null && !["string", "number", "boolean"].includes(typeof expected)) {
      errors.push({ path: `${fieldPath}.${key}`, message: "where values must be primitive" });
    }
  }
}

function validateOutputMessages(messages, errors) {
  if (!Array.isArray(messages)) {
    errors.push({ path: "output.messages", message: "must be an array" });
    return;
  }
  for (let index = 0; index < messages.length; index += 1) {
    const rule = messages[index];
    const basePath = `output.messages[${index}]`;
    if (!isPlainObject(rule)) {
      errors.push({ path: basePath, message: "must be an object" });
      continue;
    }
    checkUnknownKeys(rule, MESSAGE_RULE_KEYS, basePath, errors);
    if (typeof rule.path !== "string" || rule.path.trim().length === 0) {
      errors.push({ path: `${basePath}.path`, message: "must be a non-empty dotted path string" });
    }
    if ("where" in rule && rule.where !== undefined) {
      validateWhereObject(rule.where, `${basePath}.where`, errors);
    }
  }
}

function validateOutputSessionId(sessionRule, errors) {
  if (sessionRule === null) return;
  const basePath = "output.sessionId";
  if (!isPlainObject(sessionRule)) {
    errors.push({ path: basePath, message: "must be null or an object" });
    return;
  }
  checkUnknownKeys(sessionRule, SESSION_RULE_KEYS, basePath, errors);
  if (!VALID_STREAMS.has(sessionRule.from)) {
    errors.push({ path: `${basePath}.from`, message: 'must be "stdout", "stderr", or "log"' });
  }
  const hasPath = typeof sessionRule.path === "string" && sessionRule.path.trim().length > 0;
  const hasPattern = typeof sessionRule.pattern === "string" && sessionRule.pattern.length > 0;
  if ("path" in sessionRule && !hasPath) {
    errors.push({ path: `${basePath}.path`, message: "must be a non-empty dotted path string" });
  }
  if ("pattern" in sessionRule) {
    validateRegexString(sessionRule.pattern, `${basePath}.pattern`, errors);
  }
  if ("where" in sessionRule) {
    validateWhereObject(sessionRule.where, `${basePath}.where`, errors);
  }
  if (!hasPath && !hasPattern) {
    errors.push({ path: basePath, message: 'must specify "path", "pattern", or both' });
  }
}

function validateOutputFailures(failures, errors) {
  if (!Array.isArray(failures)) {
    errors.push({ path: "output.failure", message: "must be an array" });
    return;
  }
  for (let index = 0; index < failures.length; index += 1) {
    const rule = failures[index];
    const basePath = `output.failure[${index}]`;
    if (!isPlainObject(rule)) {
      errors.push({ path: basePath, message: "must be an object" });
      continue;
    }
    checkUnknownKeys(rule, FAILURE_RULE_KEYS, basePath, errors);
    if (!VALID_STREAMS.has(rule.stream)) {
      errors.push({ path: `${basePath}.stream`, message: 'must be "stdout", "stderr", or "log"' });
    }
    if (!VALID_FAILURE_STATUSES.has(rule.status)) {
      errors.push({ path: `${basePath}.status`, message: 'must be "failed" or "timeout"' });
    }
    if (typeof rule.reason !== "string" || rule.reason.trim().length === 0) {
      errors.push({ path: `${basePath}.reason`, message: "must be a non-empty string" });
    }
    if ("pattern" in rule) validateRegexString(rule.pattern, `${basePath}.pattern`, errors);
    if ("where" in rule) validateWhereObject(rule.where, `${basePath}.where`, errors);
    if ("notWhere" in rule) validateWhereObject(rule.notWhere, `${basePath}.notWhere`, errors);
    if (!("pattern" in rule) && !("where" in rule)) {
      errors.push({ path: basePath, message: 'must specify "pattern" or "where"' });
    }
    if ("pattern" in rule && "where" in rule) {
      errors.push({ path: basePath, message: 'must not combine "pattern" and "where"; add two rules instead' });
    }
    if ("where" in rule && rule.stream !== "stdout") {
      errors.push({ path: `${basePath}.where`, message: 'works only with stream "stdout"' });
    }
  }
}

function validateOutputSection(output, errors) {
  if (!isPlainObject(output)) {
    errors.push({ path: "output", message: "must be an object" });
    return;
  }
  checkUnknownKeys(output, OUTPUT_KEYS, "output", errors);
  if (!VALID_OUTPUT_FORMATS.has(output.format)) {
    errors.push({ path: "output.format", message: 'must be "text", "json", or "jsonl"' });
  }
  if (!VALID_MESSAGE_JOINS.has(output.messageJoin)) {
    errors.push({ path: "output.messageJoin", message: 'must be "last" or "concat"' });
  }
  validateOutputMessages(output.messages, errors);
  validateOutputSessionId(output.sessionId, errors);
  validateOutputFailures(output.failure, errors);
}

function validateModesAndPrompt(candidate, errors) {
  if (!isPlainObject(candidate.modes)) {
    errors.push({ path: "modes", message: "must be an object" });
  } else {
    checkUnknownKeys(candidate.modes, MODES_KEYS, "modes", errors);
    validateArgTemplateList(candidate.modes.write, "modes.write", false, errors);
    validateNullableArgList(candidate.modes.readOnly, "modes.readOnly", errors);
  }

  if (!isPlainObject(candidate.prompt)) {
    errors.push({ path: "prompt", message: "must be an object" });
    return;
  }
  checkUnknownKeys(candidate.prompt, PROMPT_KEYS, "prompt", errors);
  const via = candidate.prompt.via;
  if (via !== "stdin" && via !== "arg") {
    errors.push({ path: "prompt.via", message: 'must be "stdin" or "arg"' });
  }
  const sawPrompt = validateArgTemplateList(candidate.prompt.args, "prompt.args", via === "arg", errors);
  if (via === "arg" && !sawPrompt) {
    errors.push({ path: "prompt.args", message: 'must include "{prompt}" when prompt.via is "arg"' });
  }
}

function validateEnvAndActivity(candidate, errors) {
  if (!isPlainObject(candidate.env)) {
    errors.push({ path: "env", message: "must be an object mapping env names to strings" });
  } else {
    for (const [key, val] of Object.entries(candidate.env)) {
      if (!SAFE_ENV_NAME_RE.test(key)) {
        errors.push({ path: `env.${key}`, message: "invalid environment variable name" });
      }
      if (typeof val !== "string" || val.includes("\0")) {
        errors.push({ path: `env.${key}`, message: "must be a string without NUL bytes" });
      }
    }
  }

  if (!isPlainObject(candidate.activity)) {
    errors.push({ path: "activity", message: "must be an object" });
  } else {
    checkUnknownKeys(candidate.activity, ACTIVITY_KEYS, "activity", errors);
    if (!Array.isArray(candidate.activity.ignoreLogPatterns)) {
      errors.push({ path: "activity.ignoreLogPatterns", message: "must be an array of regex strings" });
    } else {
      for (let index = 0; index < candidate.activity.ignoreLogPatterns.length; index += 1) {
        validateRegexString(
          candidate.activity.ignoreLogPatterns[index],
          `activity.ignoreLogPatterns[${index}]`,
          errors,
        );
      }
    }
  }
}

export function validateDriver(candidate) {
  const errors = [];
  if (!isPlainObject(candidate)) {
    return { ok: false, errors: [{ path: "", message: "driver must be a JSON object" }] };
  }
  checkUnknownKeys(candidate, ROOT_KEYS, "", errors);

  if (candidate.schema !== DRIVER_SCHEMA) {
    errors.push({ path: "schema", message: `must equal "${DRIVER_SCHEMA}"` });
  }
  if ("note" in candidate && typeof candidate.note !== "string") {
    errors.push({ path: "note", message: "must be a string" });
  }
  if (typeof candidate.id !== "string" || !SAFE_ID_RE.test(candidate.id)) {
    errors.push({ path: "id", message: "must be a valid worker ID" });
  }
  if (typeof candidate.displayName !== "string" || candidate.displayName.trim().length === 0 || CONTROL_CHAR_RE.test(candidate.displayName)) {
    errors.push({ path: "displayName", message: "must be a non-empty string without control characters" });
  }
  if (typeof candidate.command !== "string" || candidate.command.trim().length === 0 || CONTROL_CHAR_RE.test(candidate.command)) {
    errors.push({ path: "command", message: "must be a non-empty command string without control characters" });
  }

  validateNullableArgList(candidate.versionArgs, "versionArgs", errors);
  validateArgTemplateList(candidate.baseArgs, "baseArgs", false, errors);
  validateNullableArgList(candidate.modelArgs, "modelArgs", errors);
  if ("effortArgs" in candidate && candidate.effortArgs !== undefined) {
    validateNullableArgList(candidate.effortArgs, "effortArgs", errors);
  }
  validateArgTemplateList(candidate.freshArgs, "freshArgs", false, errors);
  validateNullableArgList(candidate.resumeArgs, "resumeArgs", errors);
  validateNullableArgList(candidate.logArgs, "logArgs", errors);
  validateNullableArgList(candidate.lastMessageArgs, "lastMessageArgs", errors);

  validateModesAndPrompt(candidate, errors);
  validateEnvAndActivity(candidate, errors);
  validateOutputSection(candidate.output, errors);

  return { ok: errors.length === 0, errors };
}

function readAndValidateDriverFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const wrapped = new Error(`Invalid JSON in worker driver ${filePath}: ${err.message}`);
    wrapped.code = "ERR_INVALID_DRIVER";
    wrapped.errors = [{ path: "", message: err.message }];
    throw wrapped;
  }
  const validation = validateDriver(parsed);
  if (!validation.ok) {
    const summary = validation.errors.map((entry) => `${entry.path || "<root>"}: ${entry.message}`).join("; ");
    const err = new Error(`Invalid worker driver in ${filePath}: ${summary}`);
    err.code = "ERR_INVALID_DRIVER";
    err.errors = validation.errors;
    throw err;
  }
  return parsed;
}

function loadDriversFromDir(dirPath, targetMap) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name.endsWith(".example.json")) {
      continue;
    }
    const filePath = path.join(dirPath, entry.name);
    try {
      const driver = readAndValidateDriverFile(filePath);
      targetMap.set(driver.id, driver);
    } catch {
      // listDrivers skips corrupt custom files so valid drivers remain discoverable; loadDriver throws.
    }
  }
}

export function listDrivers(env = process.env, options = {}) {
  const { bundledDir = BUNDLED_WORKERS_DIR } = options;
  const driversById = new Map();
  loadDriversFromDir(bundledDir, driversById);
  loadDriversFromDir(harnessPaths(env).workers, driversById);
  return [...driversById.values()].sort((left, right) => left.id.localeCompare(right.id));
}

export function loadDriver(id, env = process.env) {
  if (typeof id !== "string" || !SAFE_ID_RE.test(id)) {
    const err = new RangeError(`Invalid worker driver ID: ${String(id)}`);
    err.code = "ERR_INVALID_DRIVER_ID";
    throw err;
  }
  const customPath = path.join(harnessPaths(env).workers, `${id}.json`);
  if (fs.existsSync(customPath)) {
    const driver = readAndValidateDriverFile(customPath);
    if (driver.id !== id) {
      const err = new Error(`Driver file ${customPath} declares id "${driver.id}", expected "${id}"`);
      err.code = "ERR_INVALID_DRIVER";
      err.errors = [{ path: "id", message: `must match filename "${id}"` }];
      throw err;
    }
    return driver;
  }
  const bundledPath = path.join(BUNDLED_WORKERS_DIR, `${id}.json`);
  if (fs.existsSync(bundledPath)) {
    return readAndValidateDriverFile(bundledPath);
  }
  const err = new Error(`Worker driver not found: ${id}`);
  err.code = "ERR_DRIVER_NOT_FOUND";
  throw err;
}

function getEnvVar(env, name) {
  if (!env) return undefined;
  if (Object.hasOwn(env, name)) return env[name];
  if (!IS_WINDOWS) return undefined;
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper) return env[key];
  }
  return undefined;
}

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  if (IS_WINDOWS) return true;
  const ext = path.extname(filePath).toLowerCase();
  if (SHIM_EXTENSIONS.has(ext) || JS_EXTENSIONS.has(ext)) return true;
  return (stat.mode & 0o111) !== 0;
}

function unparsableShimError(shimPath, detail) {
  const err = new Error(
    `Cannot safely parse batch shim "${shimPath}" (${detail}). Configure the real binary path in the worker driver instead.`,
  );
  err.code = "ERR_UNPARSABLE_SHIM";
  return err;
}

function tokenizeBatchCommand(commandLine, shimPath) {
  const tokens = [];
  let current = "";
  let inQuotes = false;
  let tokenStarted = false;

  for (let index = 0; index < commandLine.length; index += 1) {
    const ch = commandLine[index];
    if (ch === '"') {
      inQuotes = !inQuotes;
      tokenStarted = true;
      continue;
    }
    if (!inQuotes && SHELL_META_RE.test(ch)) {
      throw unparsableShimError(shimPath, `disallowed shell operator "${ch}"`);
    }
    if (!inQuotes && (ch === " " || ch === "\t")) {
      if (tokenStarted) {
        tokens.push(current);
        current = "";
        tokenStarted = false;
      }
      continue;
    }
    current += ch;
    tokenStarted = true;
  }
  if (inQuotes) {
    throw unparsableShimError(shimPath, "unbalanced quotes");
  }
  if (tokenStarted) tokens.push(current);
  return tokens;
}

function isShimBoilerplateLine(trimmed) {
  if (!trimmed) return true;
  const cleaned = trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed;
  const lower = cleaned.toLowerCase();
  if (lower.startsWith("rem ") || lower === "rem" || lower.startsWith("::")) return true;
  if (/^echo\s+off$/i.test(cleaned)) return true;
  if (/^:(?:find_dp0|start)$/i.test(cleaned)) return true;
  if (/^(?:setlocal|endlocal|exit\s+\/b|goto\s+start|call\s+:find_dp0)$/i.test(cleaned)) return true;
  if (/^set\s+pathext=/i.test(cleaned)) return true;
  if (/^if\s+exist\s+"?(?:%dp0%|%~dp0)[\\/]*node\.exe"?\s*\($/i.test(cleaned)) return true;
  if (/^\)\s*else\s*\($/i.test(cleaned) || cleaned === ")") return true;
  return false;
}

function extractShimExecLines(shimText, shimPath) {
  const lines = shimText.replaceAll("\r\n", "\n").split("\n");
  const vars = { hasProgNode: false, sawNodeIfExist: false };
  const execLines = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const cleaned = trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed;
    if (/^if\s+exist\s+"?(?:%dp0%|%~dp0)[\\/]*node\.exe"?\s*\($/i.test(cleaned)) {
      vars.sawNodeIfExist = true;
      continue;
    }
    if (isShimBoilerplateLine(trimmed)) continue;

    const setMatch = /^set\s+"?([A-Za-z_][A-Za-z0-9_]*)=(.+?)"?$/i.exec(cleaned);
    if (setMatch) {
      const varName = setMatch[1].toLowerCase();
      const varValue = setMatch[2].trim();
      if (varName === "dp0" || varName === "basedir") {
        if (!/^%~dp0$/i.test(varValue)) {
          throw unparsableShimError(shimPath, `unsupported ${setMatch[1]} assignment`);
        }
        continue;
      }
      if (varName === "_prog") {
        if (/^(?:node(?:\.exe)?|(?:%dp0%|%~dp0)[\\/]*node\.exe)$/i.test(varValue)) {
          vars.hasProgNode = true;
          continue;
        }
        throw unparsableShimError(shimPath, "unsupported _prog target");
      }
      throw unparsableShimError(shimPath, `unsupported variable assignment "${setMatch[1]}"`);
    }
    execLines.push(cleaned.replace(NPM_EXEC_PREFIX_RE, ""));
  }

  if (execLines.length === 1) return { execLines, vars };
  if (execLines.length === 2 && vars.sawNodeIfExist) return { execLines, vars };
  throw unparsableShimError(shimPath, `expected 1 command line, found ${execLines.length}`);
}

function expandShimToken(token, shimDir, shimPath) {
  const dirPrefixMatch = /^(?:%dp0%|%~dp0|%basedir%)[\\/]*(.*)$/i.exec(token);
  if (dirPrefixMatch) {
    const relativeTarget = dirPrefixMatch[1].replaceAll("\\", path.sep);
    if (relativeTarget.includes("%")) {
      throw unparsableShimError(shimPath, `unexpanded variable in "${token}"`);
    }
    return path.resolve(shimDir, relativeTarget);
  }
  if (/^%_prog%$/i.test(token)) return "__SHIM_NODE__";
  if (token.includes("%")) {
    throw unparsableShimError(shimPath, `unexpanded variable in "${token}"`);
  }
  return token;
}

function resolveNodeShimTarget(rawArgs, shimPath) {
  let scriptIndex = -1;
  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg.startsWith("-")) continue;
    scriptIndex = index;
    break;
  }
  if (scriptIndex === -1) {
    throw unparsableShimError(shimPath, "node shim missing target script");
  }
  const scriptPath = rawArgs[scriptIndex];
  const ext = path.extname(scriptPath).toLowerCase();
  if (!JS_EXTENSIONS.has(ext) || !isRegularFile(scriptPath)) {
    throw unparsableShimError(shimPath, `node shim script not found: "${scriptPath}"`);
  }
  return { file: process.execPath, args: rawArgs };
}

function parseSingleShimLine(execLine, context) {
  const { shimDir, canonical, vars, depth, visited } = context;
  const tokens = tokenizeBatchCommand(execLine, canonical);
  if (tokens.length < 2 || tokens[tokens.length - 1] !== "%*") {
    throw unparsableShimError(canonical, "shim must forward arguments with %*");
  }

  const expanded = tokens.slice(0, -1).map((token) => expandShimToken(token, shimDir, canonical));
  const [program, ...fixedArgs] = expanded;
  const programBase = path.basename(program).toLowerCase();

  if (program === "__SHIM_NODE__") {
    if (!vars.hasProgNode) throw unparsableShimError(canonical, "undefined _prog");
    return resolveNodeShimTarget(fixedArgs, canonical);
  }
  if (programBase === "node" || programBase === "node.exe") {
    return resolveNodeShimTarget(fixedArgs, canonical);
  }
  if (BLOCKED_SHELL_NAMES.has(programBase)) {
    throw unparsableShimError(canonical, `refusing shell target "${programBase}"`);
  }

  const ext = path.extname(program).toLowerCase();
  if (SHIM_EXTENSIONS.has(ext)) {
    if (!isRegularFile(program)) throw unparsableShimError(canonical, `chained shim not found: "${program}"`);
    const nested = parseCmdShim(program, depth + 1, visited);
    return { file: nested.file, args: [...nested.args, ...fixedArgs] };
  }
  if (JS_EXTENSIONS.has(ext)) {
    if (!isRegularFile(program)) throw unparsableShimError(canonical, `script not found: "${program}"`);
    return { file: process.execPath, args: [program, ...fixedArgs] };
  }
  if (!isRegularFile(program)) {
    throw unparsableShimError(canonical, `target executable not found: "${program}"`);
  }
  return { file: program, args: fixedArgs };
}

function parseCmdShim(shimPath, depth = 0, visited = new Set()) {
  if (depth >= MAX_SHIM_DEPTH) {
    throw unparsableShimError(shimPath, "shim chain too deep");
  }
  const canonical = path.resolve(shimPath);
  if (visited.has(canonical)) {
    throw unparsableShimError(shimPath, "cyclic shim reference");
  }
  visited.add(canonical);

  const shimText = fs.readFileSync(canonical, "utf8");
  const shimDir = path.dirname(canonical);
  const { execLines, vars } = extractShimExecLines(shimText, canonical);
  const resolvedList = execLines.map((line) =>
    parseSingleShimLine(line, { shimDir, canonical, vars, depth, visited }),
  );
  if (resolvedList.length === 2) {
    const [first, second] = resolvedList;
    if (first.file !== second.file || JSON.stringify(first.args) !== JSON.stringify(second.args)) {
      throw unparsableShimError(canonical, "conflicting conditional branches");
    }
  }
  return resolvedList[0];
}

function finalizeResolvedFile(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (BLOCKED_SHELL_NAMES.has(base)) {
    const err = new Error(`Refusing to execute shell command "${filePath}"`);
    err.code = "ERR_DISALLOWED_SHELL";
    throw err;
  }
  const ext = path.extname(filePath).toLowerCase();
  if (SHIM_EXTENSIONS.has(ext)) return parseCmdShim(filePath);
  if (JS_EXTENSIONS.has(ext)) return { file: process.execPath, args: [filePath] };
  return { file: filePath, args: [] };
}

function getPathExtensions(env) {
  if (!IS_WINDOWS) return [""];
  const rawExt = getEnvVar(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD";
  return rawExt
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function findPathCandidates(command, env) {
  const hasDirSep = command.includes("/") || command.includes("\\");
  const hasExtension = path.extname(command).length > 0;
  const exts = getPathExtensions(env);

  if (hasDirSep) {
    const resolved = path.resolve(command);
    if (hasExtension || !IS_WINDOWS) return [resolved];
    return [resolved, ...exts.map((ext) => `${resolved}${ext}`)];
  }

  const rawPath = getEnvVar(env, "PATH") || "";
  const dirs = rawPath
    .split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);

  const candidates = [];
  for (const dir of dirs) {
    if (hasExtension || !IS_WINDOWS) {
      candidates.push(path.join(dir, command));
    } else {
      for (const ext of exts) {
        candidates.push(path.join(dir, `${command}${ext}`));
      }
    }
  }
  return candidates;
}

export function resolveCommand(command, env = process.env) {
  if (typeof command !== "string" || command.trim().length === 0 || CONTROL_CHAR_RE.test(command)) {
    const err = new RangeError("resolveCommand expects a non-empty command string without control characters");
    err.code = "ERR_INVALID_COMMAND";
    throw err;
  }
  const trimmed = command.trim();
  const baseLower = path.basename(trimmed).toLowerCase();
  if (BLOCKED_SHELL_NAMES.has(baseLower)) {
    const err = new Error(`Refusing to execute shell command "${trimmed}"`);
    err.code = "ERR_DISALLOWED_SHELL";
    throw err;
  }

  for (const candidate of findPathCandidates(trimmed, env)) {
    if (isExecutableFile(candidate)) {
      return finalizeResolvedFile(candidate);
    }
  }

  const err = new Error(`Worker command not found on PATH: ${trimmed}`);
  err.code = "ENOENT";
  throw err;
}

function makeInvocationError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function expandArgList(templates, values) {
  const expanded = [];
  for (const template of templates) {
    let containsPrompt = false;
    const replaced = template.replace(PLACEHOLDER_RE, (_, name) => {
      if (!ALLOWED_PLACEHOLDERS.has(name)) {
        throw makeInvocationError("ERR_UNKNOWN_PLACEHOLDER", `Unknown placeholder "{${name}}"`);
      }
      const val = values[name];
      if (val === undefined || val === null) {
        throw makeInvocationError("ERR_MISSING_PLACEHOLDER_VALUE", `Missing value for placeholder "{${name}}"`);
      }
      if (name === "prompt") containsPrompt = true;
      return String(val);
    });

    const controlCheck = containsPrompt ? PROMPT_DISALLOWED_CONTROL_RE : CONTROL_CHAR_RE;
    if (controlCheck.test(replaced)) {
      throw makeInvocationError("ERR_INVALID_ARGUMENT", "Control characters are not allowed in worker arguments");
    }
    expanded.push(replaced);
  }
  return expanded;
}

function validateOptionalToken(raw, { label, supported, unsupportedCode, driverId }) {
  if (raw === undefined || raw === null) return;
  if (typeof raw !== "string" || !SAFE_TOKEN_RE.test(raw)) {
    throw makeInvocationError("ERR_INVALID_ARGUMENT", `Invalid ${label}: ${String(raw)}`);
  }
  if (!supported) {
    throw makeInvocationError(unsupportedCode, `Worker "${driverId}" does not support ${label}`);
  }
}

function validateInvocationOptions(driver, options) {
  const mode = options.mode ?? "write";
  if (mode !== "write" && mode !== "readOnly") {
    throw makeInvocationError("ERR_INVALID_MODE", `Invalid mode: ${String(mode)}`);
  }
  if (mode === "readOnly" && driver.modes.readOnly === null) {
    throw makeInvocationError(
      "ERR_READ_ONLY_UNSUPPORTED",
      `Worker "${driver.id}" does not support enforced read-only mode`,
    );
  }
  validateOptionalToken(options.model, {
    label: "model",
    supported: driver.modelArgs !== null,
    unsupportedCode: "ERR_MODEL_UNSUPPORTED",
    driverId: driver.id,
  });
  validateOptionalToken(options.effort, {
    label: "effort",
    supported: Boolean(driver.effortArgs),
    unsupportedCode: "ERR_EFFORT_UNSUPPORTED",
    driverId: driver.id,
  });
  validateOptionalToken(options.sessionId, {
    label: "sessionId",
    supported: driver.resumeArgs !== null,
    unsupportedCode: "ERR_RESUME_UNSUPPORTED",
    driverId: driver.id,
  });

  if (typeof options.prompt !== "string") {
    throw makeInvocationError("ERR_INVALID_ARGUMENT", "prompt must be a string");
  }
  if (driver.prompt.via === "arg" && options.prompt.length > MAX_ARG_PROMPT_CHARS) {
    throw makeInvocationError(
      "ERR_PROMPT_TOO_LARGE",
      `Prompt length (${options.prompt.length}) exceeds the ${MAX_ARG_PROMPT_CHARS} character argument limit`,
    );
  }
  const tierArgs = options.tierArgs ?? [];
  if (!Array.isArray(tierArgs)) {
    throw makeInvocationError("ERR_INVALID_ARGUMENT", "tierArgs must be an array of strings");
  }
  for (const arg of tierArgs) {
    if (typeof arg !== "string" || CONTROL_CHAR_RE.test(arg)) {
      throw makeInvocationError("ERR_INVALID_ARGUMENT", "tierArgs entries must be strings without control characters");
    }
  }
  return { mode, tierArgs };
}

export function buildInvocation(driver, options = {}) {
  const validation = validateDriver(driver);
  if (!validation.ok) {
    const err = makeInvocationError("ERR_INVALID_DRIVER", "Invalid worker driver");
    err.errors = validation.errors;
    throw err;
  }

  const { mode, tierArgs } = validateInvocationOptions(driver, options);
  const baseEnv = options.env ?? process.env;
  const resolved = resolveCommand(driver.command, baseEnv);

  const placeholderValues = {
    model: options.model ?? null,
    effort: options.effort ?? null,
    cwd: options.cwd ?? null,
    logFile: options.logFile ?? null,
    lastMessageFile: options.lastMessageFile ?? null,
    sessionId: options.sessionId ?? null,
    prompt: options.prompt,
    runId: options.runId ?? null,
  };

  const segments = [
    driver.baseArgs,
    options.model ? driver.modelArgs : null,
    options.effort ? driver.effortArgs : null,
    driver.modes[mode],
    options.logFile ? driver.logArgs : null,
    options.lastMessageFile ? driver.lastMessageArgs : null,
    tierArgs,
    options.sessionId ? driver.resumeArgs : driver.freshArgs,
    driver.prompt.args,
  ];

  const expandedArgs = [...resolved.args];
  for (const segment of segments) {
    if (Array.isArray(segment) && segment.length > 0) {
      expandedArgs.push(...expandArgList(segment, placeholderValues));
    }
  }

  const childEnv = {
    ...baseEnv,
    ...driver.env,
    CLI_HARNESS_WORKER: "1",
  };
  if (typeof options.runId === "string" && options.runId.length > 0) {
    childEnv.CLI_HARNESS_RUN_ID = options.runId;
  }

  return {
    file: resolved.file,
    args: expandedArgs,
    stdin: driver.prompt.via === "stdin" ? options.prompt : null,
    env: childEnv,
  };
}
