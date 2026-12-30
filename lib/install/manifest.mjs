import fs from "node:fs";
import path from "node:path";

import { canonicalPathKey } from "./fs-ops.mjs";

export const MANIFEST_SCHEMA = "cli-harness.manifest.v1";
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const VALID_FILE_CATEGORIES = new Set(["app", "config", "skill"]);
const VALID_BLOCK_CATEGORIES = new Set(["policy", "rule-block"]);

function isPlainObject(candidate) {
  return candidate !== null && typeof candidate === "object" && !Array.isArray(candidate);
}

function makeManifestError(message) {
  const err = new Error(message);
  err.code = "ERR_INVALID_MANIFEST";
  return err;
}

export function validateManifest(candidate) {
  if (!isPlainObject(candidate)) {
    return { ok: false, message: "manifest must be a JSON object" };
  }
  if (candidate.schema !== MANIFEST_SCHEMA) {
    return { ok: false, message: `manifest schema must equal "${MANIFEST_SCHEMA}"` };
  }
  if (typeof candidate.version !== "string" || candidate.version.trim().length === 0) {
    return { ok: false, message: "manifest version must be a non-empty string" };
  }
  if (!Array.isArray(candidate.orchestrators) || !candidate.orchestrators.every((id) => typeof id === "string")) {
    return { ok: false, message: "manifest orchestrators must be an array of strings" };
  }
  if (!isPlainObject(candidate.files) || !isPlainObject(candidate.blocks)) {
    return { ok: false, message: "manifest files and blocks must be objects" };
  }
  for (const [filePath, entry] of Object.entries(candidate.files)) {
    if (
      !isPlainObject(entry) ||
      !VALID_FILE_CATEGORIES.has(entry.category) ||
      typeof entry.sha256 !== "string" ||
      !HEX_SHA256_RE.test(entry.sha256) ||
      typeof entry.created !== "boolean"
    ) {
      return { ok: false, message: `invalid manifest file entry for "${filePath}"` };
    }
  }
  for (const [blockPath, entry] of Object.entries(candidate.blocks)) {
    if (
      !isPlainObject(entry) ||
      !VALID_BLOCK_CATEGORIES.has(entry.category) ||
      typeof entry.sha256 !== "string" ||
      !HEX_SHA256_RE.test(entry.sha256) ||
      typeof entry.comment !== "string" ||
      typeof entry.created !== "boolean"
    ) {
      return { ok: false, message: `invalid manifest block entry for "${blockPath}"` };
    }
  }
  if (candidate.createdDirs !== undefined && (!Array.isArray(candidate.createdDirs) || !candidate.createdDirs.every((d) => typeof d === "string"))) {
    return { ok: false, message: "manifest createdDirs must be an array of strings" };
  }
  return { ok: true, message: null };
}

export function loadManifest(manifestPath) {
  let rawText;
  try {
    rawText = fs.readFileSync(manifestPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { exists: false, manifest: null };
    }
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw makeManifestError(`Corrupt install manifest in ${manifestPath}: ${err.message}`);
  }

  const check = validateManifest(parsed);
  if (!check.ok) {
    throw makeManifestError(`Invalid install manifest in ${manifestPath}: ${check.message}`);
  }
  return { exists: true, manifest: parsed };
}

export function indexManifestEntries(manifest) {
  const filesByKey = new Map();
  const blocksByKey = new Map();
  if (!manifest) return { filesByKey, blocksByKey };

  for (const [storedPath, entry] of Object.entries(manifest.files)) {
    filesByKey.set(canonicalPathKey(storedPath), { storedPath, entry });
  }
  for (const [storedPath, entry] of Object.entries(manifest.blocks)) {
    blocksByKey.set(canonicalPathKey(storedPath), { storedPath, entry });
  }
  return { filesByKey, blocksByKey };
}

export function isSkillManagedInManifest(realSkillDir, manifestIndex) {
  const prefixKey = `${canonicalPathKey(realSkillDir)}${path.sep}`;
  for (const [key, record] of manifestIndex.filesByKey.entries()) {
    if (record.entry.category === "skill" && key.startsWith(prefixKey)) {
      return true;
    }
  }
  return false;
}
