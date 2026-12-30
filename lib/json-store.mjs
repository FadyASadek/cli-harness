import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { assertWritablePath } from "./paths.mjs";

const IS_WINDOWS = process.platform === "win32";
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const DEFAULT_MAX_JSON_BYTES = 2 * 1024 * 1024;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const MAX_RENAME_RETRIES = 4;
const RENAME_BACKOFF_STEP_MS = 15;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(milliseconds) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, milliseconds);
}

function renameWithRetry(sourcePath, targetPath) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(sourcePath, targetPath);
      return;
    } catch (err) {
      if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt >= MAX_RENAME_RETRIES) {
        throw err;
      }
      sleepSync(RENAME_BACKOFF_STEP_MS * (attempt + 1));
    }
  }
}

function removeTempQuietly(tempPath) {
  try {
    fs.unlinkSync(tempPath);
  } catch {
    // Best-effort temp cleanup after a failed write or rename; preserve the original error.
  }
}

export function ensurePrivateDir(dirPath, options = {}) {
  const { env = process.env } = options;
  assertWritablePath(dirPath, env);
  const resolved = resolve(dirPath);
  fs.mkdirSync(resolved, { recursive: true, mode: PRIVATE_DIR_MODE });
  if (!IS_WINDOWS) {
    fs.chmodSync(resolved, PRIVATE_DIR_MODE);
  }
  return resolved;
}

export function writeFileAtomic(filePath, content, options = {}) {
  const { mode = PRIVATE_FILE_MODE, env = process.env } = options;
  assertWritablePath(filePath, env);

  const resolvedPath = resolve(filePath);
  const parentDir = dirname(resolvedPath);
  fs.mkdirSync(parentDir, { recursive: true, mode: PRIVATE_DIR_MODE });

  const tempName = `.${basename(resolvedPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const tempPath = join(parentDir, tempName);

  try {
    if (typeof content === "string") {
      fs.writeFileSync(tempPath, content, { encoding: "utf8", mode });
    } else if (content instanceof Uint8Array) {
      fs.writeFileSync(tempPath, content, { mode });
    } else {
      throw new TypeError("writeFileAtomic expects a string or Uint8Array");
    }
    if (!IS_WINDOWS) {
      fs.chmodSync(tempPath, mode);
    }
    renameWithRetry(tempPath, resolvedPath);
  } catch (err) {
    removeTempQuietly(tempPath);
    throw err;
  }
}

export function writeJsonAtomic(filePath, payload, options = {}) {
  const serialized = JSON.stringify(payload, null, 2);
  if (serialized === undefined) {
    throw new TypeError("writeJsonAtomic cannot serialize undefined");
  }
  writeFileAtomic(filePath, `${serialized}\n`, options);
}

export function readJson(filePath, options = {}) {
  const { maxBytes = DEFAULT_MAX_JSON_BYTES } = options;
  if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new RangeError("readJson maxBytes must be a positive finite number");
  }

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return null;

  let rawBuffer;
  try {
    rawBuffer = fs.readFileSync(filePath);
  } catch {
    return null;
  }
  if (rawBuffer.length === 0 || rawBuffer.length > maxBytes) return null;

  try {
    return JSON.parse(rawBuffer.toString("utf8"));
  } catch {
    return null;
  }
}
