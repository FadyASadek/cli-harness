import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expandHome } from "./paths.mjs";

const ADAPTER_SCHEMA = "cli-harness.orchestrator.v1";
const ORCHESTRATORS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "orchestrators");
const ROLLOUT_FIRST_LINE_MAX_BYTES = 1024 * 1024;
const ROLLOUT_SCAN_MAX_DEPTH = 5;
const SAFE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VALID_NESTED_CHECKS = new Set(["codex-rollout"]);
const ADAPTER_KEYS = new Set([
  "schema",
  "id",
  "displayName",
  "badge",
  "instructionFile",
  "skillsDir",
  "ruleBlocks",
  "sessionEnv",
  "sessionEnvPriority",
  "nestedWorkerCheck",
  "maxBytes",
]);

function isPlainObject(candidate) {
  return candidate !== null && typeof candidate === "object" && !Array.isArray(candidate);
}

function validateAdapter(adapter, expectedId, filePath) {
  if (!isPlainObject(adapter)) {
    throw new Error(`Invalid orchestrator adapter in ${filePath}: expected JSON object`);
  }
  for (const key of Object.keys(adapter)) {
    if (!ADAPTER_KEYS.has(key)) {
      throw new Error(`Invalid orchestrator adapter in ${filePath}: unknown property "${key}"`);
    }
  }
  if (adapter.schema !== ADAPTER_SCHEMA) {
    throw new Error(`Invalid orchestrator adapter in ${filePath}: schema must equal "${ADAPTER_SCHEMA}"`);
  }
  if (typeof adapter.id !== "string" || !SAFE_ID_RE.test(adapter.id) || adapter.id !== expectedId) {
    throw new Error(`Invalid orchestrator adapter in ${filePath}: id must match directory "${expectedId}"`);
  }
  if (typeof adapter.displayName !== "string" || adapter.displayName.trim().length === 0) {
    throw new Error(`Invalid orchestrator adapter in ${filePath}: displayName must be non-empty`);
  }
  if (!isPlainObject(adapter.badge) || typeof adapter.badge.label !== "string" || typeof adapter.badge.color !== "string") {
    throw new Error(`Invalid orchestrator adapter in ${filePath}: badge requires string label and color`);
  }
  if (adapter.instructionFile !== null && typeof adapter.instructionFile !== "string") {
    throw new Error(`Invalid orchestrator adapter in ${filePath}: instructionFile must be string or null`);
  }
  if (adapter.skillsDir !== null && typeof adapter.skillsDir !== "string") {
    throw new Error(`Invalid orchestrator adapter in ${filePath}: skillsDir must be string or null`);
  }
  if (!Array.isArray(adapter.ruleBlocks) || !Array.isArray(adapter.sessionEnv)) {
    throw new Error(`Invalid orchestrator adapter in ${filePath}: ruleBlocks and sessionEnv must be arrays`);
  }
  for (const block of adapter.ruleBlocks) {
    if (!isPlainObject(block) || typeof block.file !== "string" || typeof block.template !== "string" || typeof block.comment !== "string") {
      throw new Error(`Invalid orchestrator adapter in ${filePath}: each ruleBlock requires string file, template, and comment`);
    }
  }
  if (typeof adapter.sessionEnvPriority !== "number" || !Number.isFinite(adapter.sessionEnvPriority)) {
    throw new Error(`Invalid orchestrator adapter in ${filePath}: sessionEnvPriority must be a finite number`);
  }
  if (adapter.nestedWorkerCheck !== null && !VALID_NESTED_CHECKS.has(adapter.nestedWorkerCheck)) {
    throw new Error(`Invalid orchestrator adapter in ${filePath}: unsupported nestedWorkerCheck`);
  }
  if (adapter.maxBytes !== null && (!Number.isInteger(adapter.maxBytes) || adapter.maxBytes <= 0)) {
    throw new Error(`Invalid orchestrator adapter in ${filePath}: maxBytes must be positive integer or null`);
  }
  return adapter;
}

function sortByPriority(adapters) {
  return [...adapters].sort(
    (left, right) => right.sessionEnvPriority - left.sessionEnvPriority || left.id.localeCompare(right.id),
  );
}

export function loadOrchestrators(orchestratorsDir = ORCHESTRATORS_DIR) {
  const entries = fs.readdirSync(orchestratorsDir, { withFileTypes: true });
  const loaded = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const adapterPath = path.join(orchestratorsDir, entry.name, "adapter.json");
    if (!fs.existsSync(adapterPath)) continue;
    const parsed = JSON.parse(fs.readFileSync(adapterPath, "utf8"));
    loaded.push(validateAdapter(parsed, entry.name, adapterPath));
  }
  return sortByPriority(loaded);
}

export function detectSession(env = process.env, orchestrators = loadOrchestrators()) {
  if (!env || typeof env !== "object") return null;
  for (const adapter of sortByPriority(orchestrators)) {
    for (const varName of adapter.sessionEnv) {
      const raw = env[varName];
      if (typeof raw === "string" && raw.trim().length > 0) {
        return { orchestrator: adapter.id, sessionId: raw.trim() };
      }
    }
  }
  return null;
}

function isTruthyEnvValue(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim().toLowerCase();
  return trimmed !== "" && trimmed !== "0" && trimmed !== "false";
}

function readFirstLineLimited(filePath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return null;
  }
  try {
    const chunkSize = 64 * 1024;
    const chunks = [];
    let totalBytes = 0;
    while (totalBytes < maxBytes) {
      const toRead = Math.min(chunkSize, maxBytes - totalBytes);
      const buffer = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buffer, 0, toRead, null);
      if (bytesRead <= 0) break;
      const slice = buffer.subarray(0, bytesRead);
      const newlineAt = slice.indexOf(0x0a);
      if (newlineAt !== -1) {
        chunks.push(slice.subarray(0, newlineAt));
        return Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
      }
      chunks.push(slice);
      totalBytes += bytesRead;
    }
    return chunks.length > 0 ? Buffer.concat(chunks).toString("utf8").replace(/\r$/, "") : null;
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Descriptor already closed.
    }
  }
}

function findRolloutFile(dirPath, threadId, depth = 0) {
  if (depth > ROLLOUT_SCAN_MAX_DEPTH) return null;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (
      entry.isFile() &&
      entry.name.startsWith("rollout-") &&
      entry.name.endsWith(".jsonl") &&
      entry.name.includes(threadId)
    ) {
      return fullPath;
    }
    if (entry.isDirectory()) {
      const nested = findRolloutFile(fullPath, threadId, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

function isCodexRolloutWorker(adapter, env) {
  let threadId = null;
  for (const varName of adapter.sessionEnv) {
    const candidate = env[varName];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      threadId = candidate.trim();
      break;
    }
  }
  if (!threadId || /[\\/\0]/.test(threadId) || !adapter.instructionFile) return false;

  const baseDir = path.dirname(expandHome(adapter.instructionFile, env));
  const rolloutPath = findRolloutFile(path.join(baseDir, "sessions"), threadId);
  if (!rolloutPath) return false;

  const firstLine = readFirstLineLimited(rolloutPath, ROLLOUT_FIRST_LINE_MAX_BYTES);
  if (!firstLine) return false;
  try {
    const meta = JSON.parse(firstLine);
    return meta?.originator === "codex_exec" || meta?.payload?.originator === "codex_exec";
  } catch {
    return false;
  }
}

export function isNestedWorker(env = process.env, orchestrators = loadOrchestrators()) {
  if (!env || typeof env !== "object") return false;
  if (isTruthyEnvValue(env.CLI_HARNESS_WORKER)) return true;

  for (const adapter of orchestrators) {
    if (adapter.nestedWorkerCheck === "codex-rollout" && isCodexRolloutWorker(adapter, env)) {
      return true;
    }
  }
  return false;
}
