import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { assertWritablePath } from "../paths.mjs";

const IS_WINDOWS = process.platform === "win32";
const MAX_SYMLINK_HOPS = 40;
const IGNORED_SOURCE_NAMES = new Set([".DS_Store", "Thumbs.db"]);

function makeFsError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function sha256Bytes(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export function canonicalPathKey(filePath) {
  const resolved = path.resolve(filePath);
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
}

function canonicalizePrefix(candidatePath) {
  let current = path.resolve(candidatePath);
  const tail = [];
  while (true) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(candidatePath);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

export function resolveRealTarget(targetPath) {
  const resolvedInitial = path.resolve(targetPath);
  let current = resolvedInitial;
  let sawSymlink = false;

  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop += 1) {
    let lstat = null;
    try {
      lstat = fs.lstatSync(current);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
    }

    if (lstat && lstat.isSymbolicLink()) {
      sawSymlink = true;
      const linkTarget = fs.readlinkSync(current);
      const realParent = canonicalizePrefix(path.dirname(current));
      current = path.resolve(realParent, linkTarget);
      continue;
    }

    const realPath = canonicalizePrefix(current);
    if (!sawSymlink && realPath !== resolvedInitial) {
      sawSymlink = true;
    }

    let stat = null;
    try {
      stat = fs.statSync(realPath);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
    }
    return {
      targetPath: resolvedInitial,
      realPath,
      isSymlink: sawSymlink,
      exists: stat !== null,
      stat,
    };
  }

  throw makeFsError("ELOOP", `Too many levels of symbolic links while resolving: ${targetPath}`);
}

function findNearestExistingAncestor(startDir) {
  let current = path.resolve(startDir);
  while (true) {
    try {
      const stat = fs.statSync(current);
      return { dirPath: current, stat };
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
      const parent = path.dirname(current);
      if (parent === current) {
        return { dirPath: current, stat: null };
      }
      current = parent;
    }
  }
}

export function assertTargetWritable(realPath, env = process.env) {
  assertWritablePath(realPath, env);
  const resolved = path.resolve(realPath);

  let fileStat = null;
  try {
    fileStat = fs.statSync(resolved);
  } catch (err) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
  }

  if (fileStat !== null) {
    if (fileStat.isDirectory()) {
      throw makeFsError("EISDIR", `Refusing to write file over directory: ${resolved}`);
    }
    if (!fileStat.isFile()) {
      throw makeFsError("EINVAL", `Target path is not a regular file: ${resolved}`);
    }
    fs.accessSync(resolved, fs.constants.W_OK);
    if (!IS_WINDOWS && (fileStat.mode & 0o222) === 0) {
      throw makeFsError("EACCES", `Target file is read-only: ${resolved}`);
    }
  }

  const ancestor = findNearestExistingAncestor(path.dirname(resolved));
  if (ancestor.stat !== null) {
    if (!ancestor.stat.isDirectory()) {
      throw makeFsError("ENOTDIR", `Parent path is not a directory: ${ancestor.dirPath}`);
    }
    if (!IS_WINDOWS) {
      fs.accessSync(ancestor.dirPath, fs.constants.W_OK | fs.constants.X_OK);
      if ((ancestor.stat.mode & 0o222) === 0) {
        throw makeFsError("EACCES", `Parent directory is read-only: ${ancestor.dirPath}`);
      }
    }
  }
}

export function collectMissingParentDirs(targetPath) {
  const missing = [];
  let current = path.dirname(path.resolve(targetPath));
  while (!fs.existsSync(current)) {
    missing.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return missing.reverse();
}

export function collectMissingDirsForDir(dirPath) {
  const missing = [];
  let current = path.resolve(dirPath);
  while (!fs.existsSync(current)) {
    missing.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return missing.reverse();
}

export function pathDepth(filePath) {
  return path.resolve(filePath).split(path.sep).filter(Boolean).length;
}

export function unlinkQuietly(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

export function pathEntryExists(targetPath) {
  return fs.lstatSync(targetPath, { throwIfNoEntry: false }) !== undefined;
}

export function rmdirIfEmpty(dirPath, env) {
  assertWritablePath(dirPath, env);
  // Windows would delete a junction here even when its target folder is full.
  if (!fs.lstatSync(dirPath, { throwIfNoEntry: false })?.isDirectory()) return;
  try {
    fs.rmdirSync(dirPath);
  } catch (err) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTEMPTY" && err?.code !== "EEXIST") {
      throw err;
    }
  }
}

export function listRegularFilesSorted(rootDir) {
  const collected = [];

  function walk(currentDir, relPrefix) {
    const entries = fs
      .readdirSync(currentDir, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      if (IGNORED_SOURCE_NAMES.has(entry.name)) continue;
      const fullPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const lstat = fs.lstatSync(fullPath);

      if (lstat.isSymbolicLink()) {
        throw makeFsError("ERR_SOURCE_SYMLINK", `Source tree must not contain symlinks: ${fullPath}`);
      }
      if (lstat.isDirectory()) {
        walk(fullPath, relPath);
      } else if (lstat.isFile()) {
        collected.push({ relPath, fullPath });
      }
    }
  }

  walk(rootDir, "");
  return collected;
}

export function decodeUtf8Exact(bytes, filePath) {
  // Decoding other encodings would replace their bytes when the file is written back.
  if (!isUtf8(bytes)) {
    throw makeFsError("ERR_NOT_UTF8", `File is not valid UTF-8, so it was left alone: ${filePath}. Save it as UTF-8 and try again.`);
  }
  return bytes.toString("utf8");
}

export function readExistingFileInfo(realPath) {
  let stat;
  try {
    stat = fs.statSync(realPath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  }
  if (!stat.isFile()) {
    throw makeFsError("EISDIR", `Expected a regular file at: ${realPath}`);
  }
  const bytes = fs.readFileSync(realPath);
  return {
    bytes,
    sha256: sha256Bytes(bytes),
    mode: stat.mode & 0o777,
  };
}
