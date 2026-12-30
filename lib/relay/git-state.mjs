import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const DIRECT_HASH_MAX_BYTES = 8 * 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;

function runGitBuffer(cwd, args) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
  });
}

function runGitText(cwd, args) {
  return runGitBuffer(cwd, args).toString("utf8");
}

export function gitCurrentBranch(cwd) {
  try {
    const branch = runGitText(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    return branch || null;
  } catch {
    return null;
  }
}

export function resolveGitRepoRoot(cwd) {
  try {
    const raw = runGitText(cwd, ["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "");
    if (!raw) return null;
    try {
      return fs.realpathSync.native(raw);
    } catch {
      return path.resolve(raw);
    }
  } catch {
    return null;
  }
}

function resolveCanonicalOrParent(targetPath) {
  const absolute = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(absolute);
  } catch {
    try {
      return path.join(fs.realpathSync.native(path.dirname(absolute)), path.basename(absolute));
    } catch {
      return absolute;
    }
  }
}

export function buildGitExclusions(repoRoot, excludedPaths = []) {
  const exclusions = [];
  for (const rawPath of excludedPaths) {
    if (typeof rawPath !== "string" || rawPath.length === 0) continue;
    const rel = path.relative(repoRoot, resolveCanonicalOrParent(rawPath));
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      continue;
    }
    exclusions.push(`:(exclude,top,literal)${rel.replaceAll("\\", "/")}`);
  }
  return exclusions;
}

export function parsePorcelainZ(buffer) {
  const text = Buffer.isBuffer(buffer) ? buffer.toString("utf8") : String(buffer ?? "");
  if (text.length === 0) return [];

  const tokens = text.split("\0");
  const entries = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.length < 4) continue;
    const xy = token.slice(0, 2);
    const entryPath = token.slice(3);
    let origPath = null;
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      origPath = tokens[index + 1] ?? null;
      index += 1;
    }
    entries.push({ xy, path: entryPath, origPath });
  }
  return entries;
}

function hashFileStreamed(filePath) {
  const hash = createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, HASH_CHUNK_BYTES, null);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function hashWorktreePath(repoRoot, relPosixPath) {
  const fullPath = path.join(repoRoot, ...relPosixPath.split("/"));
  let stat;
  try {
    stat = fs.lstatSync(fullPath);
  } catch (err) {
    if (err?.code === "ENOENT") return "missing";
    throw err;
  }

  if (stat.isSymbolicLink()) {
    return `symlink:${fs.readlinkSync(fullPath)}`;
  }
  if (stat.isFile()) {
    const digest =
      stat.size <= DIRECT_HASH_MAX_BYTES
        ? createHash("sha256").update(fs.readFileSync(fullPath)).digest("hex")
        : hashFileStreamed(fullPath);
    return `file:${stat.mode}:${stat.size}:${digest}`;
  }
  if (stat.isDirectory()) {
    return `dir:${stat.mode}`;
  }
  return `other:${stat.mode}`;
}

function readHeadOid(repoRoot) {
  try {
    return runGitText(repoRoot, ["rev-parse", "--verify", "HEAD"]).trim() || null;
  } catch {
    return null;
  }
}

function readStagedRawMap(repoRoot, pathspec) {
  const staged = new Map();
  let raw;
  try {
    raw = runGitBuffer(repoRoot, ["diff", "--cached", "--raw", "--full-index", "--no-renames", "-z", "--", ...pathspec]);
  } catch {
    return staged;
  }
  const tokens = raw.toString("utf8").split("\0");
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const meta = tokens[index];
    const filePath = tokens[index + 1];
    if (!meta || !filePath) continue;
    staged.set(filePath, meta);
  }
  return staged;
}

export function captureGitSnapshot(cwd, excludedPaths = []) {
  const repoRoot = resolveGitRepoRoot(cwd);
  if (!repoRoot) return null;

  try {
    const pathspec = [":(top)", ...buildGitExclusions(repoRoot, excludedPaths)];
    const statusBuf = runGitBuffer(repoRoot, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--",
      ...pathspec,
    ]);
    const parsed = parsePorcelainZ(statusBuf);
    const stagedMap = readStagedRawMap(repoRoot, pathspec);
    const entries = new Map();

    for (const item of parsed) {
      entries.set(item.path, {
        xy: item.xy,
        origPath: item.origPath,
        worktreeSig: hashWorktreePath(repoRoot, item.path),
        stagedSig: stagedMap.get(item.path) ?? null,
      });
    }

    return {
      repoRoot,
      headOid: readHeadOid(repoRoot),
      entries,
    };
  } catch {
    return null;
  }
}

function readCommittedDiffPaths(repoRoot, beforeHead, afterHead, excludedPaths) {
  if (!beforeHead || !afterHead || beforeHead === afterHead) return [];
  try {
    const pathspec = [":(top)", ...buildGitExclusions(repoRoot, excludedPaths)];
    const buf = runGitBuffer(repoRoot, ["diff", "--name-only", "-z", beforeHead, afterHead, "--", ...pathspec]);
    return buf.toString("utf8").split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

function entryChanged(beforeEntry, afterEntry) {
  if (!beforeEntry || !afterEntry) return true;
  return (
    beforeEntry.xy !== afterEntry.xy ||
    beforeEntry.origPath !== afterEntry.origPath ||
    beforeEntry.worktreeSig !== afterEntry.worktreeSig ||
    beforeEntry.stagedSig !== afterEntry.stagedSig
  );
}

export function diffGitSnapshots(before, after, excludedPaths = []) {
  if (!before || !after) return null;
  const touched = new Set();

  for (const [filePath, afterEntry] of after.entries) {
    const beforeEntry = before.entries.get(filePath);
    if (entryChanged(beforeEntry, afterEntry)) {
      touched.add(filePath);
      if (afterEntry.origPath) touched.add(afterEntry.origPath);
    }
  }

  for (const [filePath, beforeEntry] of before.entries) {
    if (!after.entries.has(filePath)) {
      touched.add(filePath);
      if (beforeEntry.origPath) touched.add(beforeEntry.origPath);
    }
  }

  for (const committedPath of readCommittedDiffPaths(
    after.repoRoot,
    before.headOid,
    after.headOid,
    excludedPaths,
  )) {
    touched.add(committedPath);
  }

  return [...touched].sort();
}
