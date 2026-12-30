import fs from "node:fs";

import { harnessPaths } from "./paths.mjs";

const CONFIG_SCHEMA = "cli-harness.config.v1";
const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SAFE_MODEL_RE = /^[A-Za-z0-9][\w.:/#@+-]*$/;
const SAFE_EFFORT_RE = /^[A-Za-z0-9][\w.-]*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const REQUIRED_TIERS = ["strong", "standard", "reviewer", "fast"];
const VALID_LANGUAGES = new Set(["en", "ar"]);
const ROOT_KEYS = new Set(["schema", "orchestrators", "worker", "tiers", "watchdog", "board", "note"]);
const TIER_KEYS = new Set(["model", "worker", "effort", "args", "note"]);
const WATCHDOG_KEYS = new Set(["stallMinutes", "longRunMinutes"]);
const BOARD_KEYS = new Set(["port", "statusDirs", "language"]);

function deepFreeze(target) {
  if (target && typeof target === "object") {
    for (const entry of Object.values(target)) {
      deepFreeze(entry);
    }
    Object.freeze(target);
  }
  return target;
}

export const DEFAULT_CONFIG = deepFreeze({
  schema: CONFIG_SCHEMA,
  orchestrators: [],
  worker: null,
  tiers: {
    strong: { model: null },
    standard: { model: null },
    reviewer: { model: null },
    fast: { model: null },
  },
  watchdog: {
    stallMinutes: 20,
    longRunMinutes: 90,
  },
  board: {
    port: 4545,
    statusDirs: [],
    language: "en",
  },
});

function isPlainObject(candidate) {
  return candidate !== null && typeof candidate === "object" && !Array.isArray(candidate);
}

function isNonNegativeFinite(candidate) {
  return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0;
}

function checkUnknownKeys(object, allowedKeys, prefix, errors) {
  for (const key of Object.keys(object)) {
    if (!allowedKeys.has(key)) {
      errors.push({ path: prefix ? `${prefix}.${key}` : key, message: `unknown property "${key}"` });
    }
  }
}

function validateOrchestrators(orchestrators, errors) {
  if (!Array.isArray(orchestrators)) {
    errors.push({ path: "orchestrators", message: "must be an array of orchestrator IDs" });
    return;
  }
  const seen = new Set();
  for (let index = 0; index < orchestrators.length; index += 1) {
    const entry = orchestrators[index];
    if (typeof entry !== "string" || !SAFE_ID_RE.test(entry)) {
      errors.push({ path: `orchestrators[${index}]`, message: "must be a valid orchestrator ID" });
    } else if (seen.has(entry)) {
      errors.push({ path: `orchestrators[${index}]`, message: `duplicate orchestrator "${entry}"` });
    } else {
      seen.add(entry);
    }
  }
}

function validateTierArgs(args, basePath, errors) {
  if (!Array.isArray(args)) {
    errors.push({ path: `${basePath}.args`, message: "must be an array of strings" });
    return;
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (typeof arg !== "string" || CONTROL_CHAR_RE.test(arg)) {
      errors.push({
        path: `${basePath}.args[${index}]`,
        message: "must be a string without control characters",
      });
    }
  }
}

function validateTierEntry(tierEntry, tierName, errors) {
  const basePath = `tiers.${tierName}`;
  if (!isPlainObject(tierEntry)) {
    errors.push({ path: basePath, message: "must be an object" });
    return;
  }
  checkUnknownKeys(tierEntry, TIER_KEYS, basePath, errors);

  if ("model" in tierEntry && tierEntry.model !== null) {
    if (typeof tierEntry.model !== "string" || !SAFE_MODEL_RE.test(tierEntry.model)) {
      errors.push({ path: `${basePath}.model`, message: "must be null or a valid model identifier" });
    }
  }
  if ("worker" in tierEntry && tierEntry.worker !== null) {
    if (typeof tierEntry.worker !== "string" || !SAFE_ID_RE.test(tierEntry.worker)) {
      errors.push({ path: `${basePath}.worker`, message: "must be null or a valid worker ID" });
    }
  }
  if ("effort" in tierEntry && tierEntry.effort !== null) {
    if (typeof tierEntry.effort !== "string" || !SAFE_EFFORT_RE.test(tierEntry.effort)) {
      errors.push({ path: `${basePath}.effort`, message: "must be null or a valid effort token" });
    }
  }
  if ("args" in tierEntry) {
    validateTierArgs(tierEntry.args, basePath, errors);
  }
  if ("note" in tierEntry && tierEntry.note !== null && typeof tierEntry.note !== "string") {
    errors.push({ path: `${basePath}.note`, message: "must be a string or null" });
  }
}

function validateTiers(tiers, errors) {
  if (!isPlainObject(tiers)) {
    errors.push({ path: "tiers", message: "must be an object containing strong, standard, reviewer, fast" });
    return;
  }
  const allowedTiers = new Set(REQUIRED_TIERS);
  for (const key of Object.keys(tiers)) {
    if (!allowedTiers.has(key)) {
      errors.push({ path: `tiers.${key}`, message: `unknown tier "${key}"` });
    }
  }
  for (const tierName of REQUIRED_TIERS) {
    if (!Object.hasOwn(tiers, tierName)) {
      errors.push({ path: `tiers.${tierName}`, message: `missing required tier "${tierName}"` });
    } else {
      validateTierEntry(tiers[tierName], tierName, errors);
    }
  }
}

function validateWatchdog(watchdog, errors) {
  if (!isPlainObject(watchdog)) {
    errors.push({ path: "watchdog", message: "must be an object" });
    return;
  }
  checkUnknownKeys(watchdog, WATCHDOG_KEYS, "watchdog", errors);
  if (!isNonNegativeFinite(watchdog.stallMinutes)) {
    errors.push({ path: "watchdog.stallMinutes", message: "must be a finite number >= 0" });
  }
  if (!isNonNegativeFinite(watchdog.longRunMinutes)) {
    errors.push({ path: "watchdog.longRunMinutes", message: "must be a finite number >= 0" });
  }
}

function validateBoard(board, errors) {
  if (!isPlainObject(board)) {
    errors.push({ path: "board", message: "must be an object" });
    return;
  }
  checkUnknownKeys(board, BOARD_KEYS, "board", errors);
  if (!Number.isInteger(board.port) || board.port < 0 || board.port > 65535) {
    errors.push({ path: "board.port", message: "must be an integer from 0 through 65535" });
  }
  if (!Array.isArray(board.statusDirs)) {
    errors.push({ path: "board.statusDirs", message: "must be an array of directory paths" });
  } else {
    for (let index = 0; index < board.statusDirs.length; index += 1) {
      const dir = board.statusDirs[index];
      if (typeof dir !== "string" || dir.trim().length === 0 || CONTROL_CHAR_RE.test(dir)) {
        errors.push({
          path: `board.statusDirs[${index}]`,
          message: "must be a non-empty path without control characters",
        });
      }
    }
  }
  if (typeof board.language !== "string" || !VALID_LANGUAGES.has(board.language)) {
    errors.push({ path: "board.language", message: 'must be "en" or "ar"' });
  }
}

export function validateConfig(candidate) {
  const errors = [];
  if (!isPlainObject(candidate)) {
    return { ok: false, errors: [{ path: "", message: "config must be a JSON object" }] };
  }
  checkUnknownKeys(candidate, ROOT_KEYS, "", errors);

  if (candidate.schema !== CONFIG_SCHEMA) {
    errors.push({ path: "schema", message: `must equal "${CONFIG_SCHEMA}"` });
  }
  validateOrchestrators(candidate.orchestrators, errors);

  if (!Object.hasOwn(candidate, "worker")) {
    errors.push({ path: "worker", message: "missing required property" });
  } else if (candidate.worker !== null) {
    if (typeof candidate.worker !== "string" || !SAFE_ID_RE.test(candidate.worker)) {
      errors.push({ path: "worker", message: "must be null or a valid worker ID" });
    }
  }

  validateTiers(candidate.tiers, errors);
  validateWatchdog(candidate.watchdog, errors);
  validateBoard(candidate.board, errors);

  if ("note" in candidate && candidate.note !== null && typeof candidate.note !== "string") {
    errors.push({ path: "note", message: "must be a string or null" });
  }
  return { ok: errors.length === 0, errors };
}

export function parsePortOverride(rawPort) {
  if (rawPort === undefined || rawPort === null || String(rawPort).trim() === "") return null;
  const trimmed = String(rawPort).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new RangeError(`Invalid CLI_HARNESS_PORT: ${rawPort}`);
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`Invalid CLI_HARNESS_PORT: ${rawPort}`);
  }
  return port;
}

function applyEnvOverrides(config, env) {
  const cloned = structuredClone(config);
  const portOverride = parsePortOverride(env?.CLI_HARNESS_PORT);
  if (portOverride !== null) {
    cloned.board.port = portOverride;
  }
  return cloned;
}

export function loadConfig(env = process.env) {
  const configPath = harnessPaths(env).config;
  let rawText;
  try {
    rawText = fs.readFileSync(configPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { config: applyEnvOverrides(DEFAULT_CONFIG, env), source: "default" };
    }
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const wrapped = new Error(`Invalid JSON in ${configPath}: ${err.message}`);
    wrapped.code = "ERR_INVALID_CONFIG";
    wrapped.errors = [{ path: "", message: err.message }];
    throw wrapped;
  }

  const validation = validateConfig(parsed);
  if (!validation.ok) {
    const summary = validation.errors.map((entry) => `${entry.path || "<root>"}: ${entry.message}`).join("; ");
    const err = new Error(`Invalid config in ${configPath}: ${summary}`);
    err.code = "ERR_INVALID_CONFIG";
    err.errors = validation.errors;
    throw err;
  }

  return { config: applyEnvOverrides(parsed, env), source: configPath };
}

export function resolveTier(config, tier = "standard") {
  if (!isPlainObject(config) || !isPlainObject(config.tiers)) {
    throw new TypeError("resolveTier expects a valid config object");
  }
  if (typeof tier !== "string" || !Object.hasOwn(config.tiers, tier)) {
    throw new RangeError(`Unknown tier: ${String(tier)}`);
  }
  const tierEntry = config.tiers[tier];
  if (!isPlainObject(tierEntry)) {
    throw new TypeError(`Tier "${tier}" must be an object`);
  }
  return {
    workerId: tierEntry.worker ?? config.worker ?? null,
    model: tierEntry.model ?? null,
    effort: tierEntry.effort ?? null,
    args: Array.isArray(tierEntry.args) ? [...tierEntry.args] : [],
  };
}
