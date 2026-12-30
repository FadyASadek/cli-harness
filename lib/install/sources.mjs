import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_CONFIG, validateConfig } from "../config.mjs";
import { loadOrchestrators } from "../orchestrators.mjs";
import { listDrivers } from "../worker-driver.mjs";
import { listRegularFilesSorted } from "./fs-ops.mjs";

export const REQUIRED_APP_DIRS = Object.freeze([
  "bin",
  "lib",
  "live-board",
  "workers",
  "presets",
  "orchestrators",
  "policy",
  "skills",
]);

// The installed commands read their version from package.json.
const APP_ROOT_FILES = Object.freeze(["package.json", "LICENSE", "THIRD_PARTY_NOTICES.md"]);

export const DEFAULT_SOURCE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const PRESET_SCHEMA = "cli-harness.preset.v1";

function isPlainObject(candidate) {
  return candidate !== null && typeof candidate === "object" && !Array.isArray(candidate);
}

function makeSourceError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function verifySourceTree(sourceRoot) {
  const resolvedRoot = path.resolve(sourceRoot);
  const missing = [];
  for (const dirName of REQUIRED_APP_DIRS) {
    const dirPath = path.join(resolvedRoot, dirName);
    let stat = null;
    try {
      stat = fs.statSync(dirPath);
    } catch {
      // Missing directory is collected below so all missing source folders are reported together.
    }
    if (!stat || !stat.isDirectory()) {
      missing.push(dirName);
    }
  }
  if (missing.length > 0) {
    const err = makeSourceError(
      "ERR_MISSING_SOURCE_DIRS",
      `Incomplete CLi-Harness source tree at "${resolvedRoot}": missing required folder(s): ${missing.join(", ")}`,
    );
    err.missingDirs = missing;
    throw err;
  }
}

function validatePreset(candidate, expectedId, filePath) {
  if (!isPlainObject(candidate)) {
    throw makeSourceError("ERR_INVALID_PRESET", `Invalid preset in ${filePath}: expected JSON object`);
  }
  if (candidate.schema !== PRESET_SCHEMA) {
    throw makeSourceError("ERR_INVALID_PRESET", `Invalid preset in ${filePath}: schema must equal "${PRESET_SCHEMA}"`);
  }
  if (candidate.id !== expectedId) {
    throw makeSourceError("ERR_INVALID_PRESET", `Invalid preset in ${filePath}: id must match "${expectedId}"`);
  }
  if (typeof candidate.displayName !== "string" || candidate.displayName.trim().length === 0) {
    throw makeSourceError("ERR_INVALID_PRESET", `Invalid preset in ${filePath}: missing displayName`);
  }
  if (typeof candidate.worker !== "string" || candidate.worker.trim().length === 0) {
    throw makeSourceError("ERR_INVALID_PRESET", `Invalid preset in ${filePath}: missing worker`);
  }
  if (!isPlainObject(candidate.tiers)) {
    throw makeSourceError("ERR_INVALID_PRESET", `Invalid preset in ${filePath}: tiers must be an object`);
  }
  return candidate;
}

function loadPresets(sourceRoot) {
  const presetsDir = path.join(sourceRoot, "presets");
  let entries;
  try {
    entries = fs.readdirSync(presetsDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }

  const presets = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name.endsWith(".example.json")) {
      continue;
    }
    const id = entry.name.slice(0, -".json".length);
    const filePath = path.join(presetsDir, entry.name);
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    presets.push(validatePreset(parsed, id, filePath));
  }
  return presets.sort((left, right) => left.id.localeCompare(right.id));
}

function readSourceVersion(sourceRoot) {
  const pkgPath = path.join(sourceRoot, "package.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    if (typeof parsed?.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // Fixture source trees may omit package.json; fall back to default version string.
  }
  return "0.1.0";
}

export function loadCatalog(sourceRoot, env = process.env) {
  const orchestratorsDir = path.join(sourceRoot, "orchestrators");
  const workersDir = path.join(sourceRoot, "workers");

  const orchestrators = fs.existsSync(orchestratorsDir) ? loadOrchestrators(orchestratorsDir) : [];
  const workers = listDrivers(env, { bundledDir: workersDir });
  const presets = loadPresets(sourceRoot);
  const version = readSourceVersion(sourceRoot);

  return {
    version,
    orchestrators,
    orchestratorById: new Map(orchestrators.map((entry) => [entry.id, entry])),
    workers,
    workerById: new Map(workers.map((entry) => [entry.id, entry])),
    presets,
    presetById: new Map(presets.map((entry) => [entry.id, entry])),
  };
}

export function buildConfigFromSelection({ orchestrators, workerId, preset }) {
  const base = structuredClone(DEFAULT_CONFIG);
  base.orchestrators = [...orchestrators];
  if (preset) {
    base.worker = workerId ?? preset.worker;
    base.tiers = structuredClone(preset.tiers);
    if (typeof preset.note === "string") {
      base.note = preset.note;
    }
  } else {
    base.worker = workerId;
  }

  const check = validateConfig(base);
  if (!check.ok) {
    const summary = check.errors.map((entry) => `${entry.path || "<root>"}: ${entry.message}`).join("; ");
    throw makeSourceError("ERR_INVALID_CONFIG", `Generated config is invalid: ${summary}`);
  }
  return base;
}

export function listSourceSkills(sourceRoot) {
  const skillsRoot = path.join(sourceRoot, "skills");
  const entries = fs
    .readdirSync(skillsRoot, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name));
  const skills = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillDir = path.join(skillsRoot, entry.name);
    skills.push({ name: entry.name, files: listRegularFilesSorted(skillDir) });
  }
  return skills;
}

export function listAppSourceFiles(sourceRoot) {
  const rootFiles = APP_ROOT_FILES.map((relPath) => ({ relPath, fullPath: path.join(sourceRoot, relPath) })).filter(
    ({ fullPath }) => fs.existsSync(fullPath),
  );
  const folderFiles = REQUIRED_APP_DIRS.flatMap((folder) =>
    listRegularFilesSorted(path.join(sourceRoot, folder)).map(({ relPath, fullPath }) => ({
      relPath: `${folder}/${relPath}`,
      fullPath,
    })),
  );
  return [...rootFiles, ...folderFiles];
}

export function appForceFlagForRelPath(relPath, flags) {
  if (!relPath) return false;
  if (relPath.startsWith("policy/") || relPath.startsWith("orchestrators/")) {
    return Boolean(flags.forcePolicy);
  }
  if (relPath.startsWith("skills/")) {
    return Boolean(flags.forceSkills);
  }
  return false;
}
