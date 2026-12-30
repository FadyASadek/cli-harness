import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import { buildGitExclusions, parsePorcelainZ, resolveGitRepoRoot } from "./git-state.mjs";
import { canonicalPath, isSameOrInside } from "./path-scope.mjs";
import { collectWorkspaceEntries, WORKSPACE_WALK_MAX_ENTRIES } from "./workspace-walk.mjs";

export const DEFAULT_LOG_READ_MAX_BYTES = 256 * 1024;
export const LINUX_MAX_POLL_INTERVAL_MS = 30_000;
export const LINUX_MIN_POLL_INTERVAL_MS = 150;

const GIT_POLL_TIMEOUT_MS = 10_000;
const GIT_POLL_MAX_BUFFER = 32 * 1024 * 1024;

function readFileRange(filePath, offset, length) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const readNow = fs.readSync(fd, buffer, totalRead, length - totalRead, offset + totalRead);
      if (readNow <= 0) break;
      totalRead += readNow;
    }
    return buffer.subarray(0, totalRead);
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Descriptor already closed.
    }
  }
}

function compileIgnorePatterns(patterns = []) {
  return patterns.map((pattern) => (pattern instanceof RegExp ? pattern : new RegExp(pattern)));
}

function hasActiveLine(lines, compiledIgnores) {
  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.trim().length === 0) continue;
    const ignored = compiledIgnores.some((regex) => regex.test(line));
    if (!ignored) return true;
  }
  return false;
}

export function createLogActivityReader({
  logPath,
  ignoreLogPatterns = [],
  onChunk = null,
  statFile = fs.statSync,
  readRange = readFileRange,
  maxReadBytes = DEFAULT_LOG_READ_MAX_BYTES,
  platform = process.platform,
}) {
  const compiledIgnores = compileIgnorePatterns(ignoreLogPatterns);
  const trackInode = platform !== "win32";

  let logOffset = 0;
  let parsedOffset = 0;
  let lastIno = null;
  let lastDev = null;
  let partialLine = "";
  let decoder = new StringDecoder("utf8");

  const resetReader = (nextOffset = 0, resetParsed = true) => {
    logOffset = nextOffset;
    if (resetParsed) parsedOffset = nextOffset;
    partialLine = "";
    decoder = new StringDecoder("utf8");
  };

  const didFileRotate = (stat) => {
    if (stat.size < logOffset) return true;
    if (
      trackInode &&
      lastIno !== null &&
      typeof stat.ino === "number" &&
      stat.ino > 0 &&
      (stat.ino !== lastIno || stat.dev !== lastDev)
    ) {
      return true;
    }
    return false;
  };

  const recordInode = (stat) => {
    if (trackInode && typeof stat.ino === "number" && stat.ino > 0) {
      lastIno = stat.ino;
      lastDev = stat.dev ?? null;
    }
  };

  const consumeChunk = (chunk, chunkStartOffset) => {
    logOffset += chunk.length;
    if (onChunk && chunkStartOffset === parsedOffset) {
      onChunk(chunk);
      parsedOffset = logOffset;
    }
    const lines = (partialLine + decoder.write(chunk)).split("\n");
    partialLine = lines.pop() ?? "";
    if (Buffer.byteLength(partialLine, "utf8") > maxReadBytes) {
      resetReader(logOffset, false);
      return true;
    }
    return hasActiveLine(lines, compiledIgnores);
  };

  const poll = () => {
    if (!logPath) return false;
    let stat;
    try {
      stat = statFile(logPath);
    } catch (err) {
      if (err?.code === "ENOENT") {
        lastIno = null;
        lastDev = null;
        resetReader(0, true);
        return false;
      }
      return true;
    }

    if (didFileRotate(stat)) {
      resetReader(0, true);
    }
    recordInode(stat);

    const delta = stat.size - logOffset;
    if (delta <= 0) return false;
    if (delta > maxReadBytes) {
      // Burst larger than per-poll cap counts as activity; keep parsedOffset for chunked drain at exit.
      resetReader(stat.size, false);
      return true;
    }

    const startOffset = logOffset;
    try {
      return consumeChunk(readRange(logPath, startOffset, delta), startOffset);
    } catch (err) {
      if (err?.code === "ENOENT") {
        lastIno = null;
        lastDev = null;
        resetReader(0, true);
        return false;
      }
      resetReader(stat.size, false);
      return true;
    }
  };

  return {
    poll,
    getParsedOffset: () => parsedOffset,
  };
}

export function shouldCountWorkspaceEvent({ workdir, outDir, filename, platform = process.platform }) {
  if (!filename) return true;
  const caseInsensitive = platform === "win32";
  const gitDir = path.join(workdir, ".git");
  const fullPath = path.resolve(workdir, String(filename));
  if (isSameOrInside(fullPath, gitDir, caseInsensitive)) return false;
  if (outDir && isSameOrInside(fullPath, outDir, caseInsensitive)) return false;
  return true;
}

function execGitBufferAsync(cwd, args) {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.quotepath=false", ...args],
      {
        cwd,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
        encoding: "buffer",
        timeout: GIT_POLL_TIMEOUT_MS,
        maxBuffer: GIT_POLL_MAX_BUFFER,
        windowsHide: true,
      },
      (err, stdout) => {
        if (err || !Buffer.isBuffer(stdout)) resolve(null);
        else resolve(stdout);
      },
    );
  });
}

export async function captureLinuxGitActivitySnapshot(cwd, excludedPaths = []) {
  const repoRoot = resolveGitRepoRoot(cwd);
  if (!repoRoot) return null;

  const pathspec = [":(top)", ...buildGitExclusions(repoRoot, excludedPaths)];
  const statusBuf = await execGitBufferAsync(repoRoot, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--",
    ...pathspec,
  ]);
  if (statusBuf === null) return null;

  const hash = createHash("sha256").update(statusBuf);
  const parsed = parsePorcelainZ(statusBuf);
  const uniquePaths = [...new Set(parsed.map((item) => item.path))].sort();

  for (const relPosix of uniquePaths) {
    const fullPath = path.join(repoRoot, ...relPosix.split("/"));
    hash.update("\0").update(relPosix).update("\0");
    try {
      const stat = fs.lstatSync(fullPath);
      hash.update(`${stat.mode}:${stat.size}:${stat.mtimeMs}`);
    } catch (err) {
      if (err?.code !== "ENOENT") return null;
      hash.update("missing");
    }
  }
  return hash.digest("hex");
}

export function captureNonGitActivitySnapshot(
  rootDir,
  excludedPaths = [],
  maxEntries = WORKSPACE_WALK_MAX_ENTRIES,
) {
  const canonicalRoot = canonicalPath(rootDir);
  const canonicalExcludes = excludedPaths.map(canonicalPath);
  const entries = collectWorkspaceEntries(canonicalRoot, canonicalExcludes, maxEntries);
  if (!entries) return null;

  const hash = createHash("sha256");
  for (const fullPath of entries) {
    const rel = path.relative(canonicalRoot, fullPath).replaceAll("\\", "/");
    hash.update(rel).update("\0");
    try {
      const stat = fs.lstatSync(fullPath);
      const kind = stat.isSymbolicLink() ? "l" : stat.isDirectory() ? "d" : "f";
      hash.update(`${kind}:${stat.mode}:${stat.size}:${stat.mtimeMs}\n`);
    } catch {
      hash.update("missing\n");
    }
  }
  return hash.digest("hex");
}

function createFsWatchMonitor({
  workdir,
  outDir,
  reopenDelayMs,
  onActivity,
  onUnhealthy,
  watchDir = fs.watch,
  pathExists = fs.existsSync,
  platform = process.platform,
}) {
  let stopped = false;
  let healthy = false;
  let watcher = null;
  let reopenTimer = null;

  const closeWatcher = () => {
    if (!watcher) return;
    try {
      watcher.close();
    } catch {
      // Watcher already closed.
    }
    watcher = null;
  };

  const recover = () => {
    healthy = false;
    if (onUnhealthy) onUnhealthy();
    closeWatcher();
    if (stopped || reopenTimer) return;
    reopenTimer = setTimeout(() => {
      reopenTimer = null;
      if (!stopped && pathExists(workdir)) open();
    }, reopenDelayMs);
    reopenTimer.unref();
  };

  const open = () => {
    if (stopped) return;
    closeWatcher();
    try {
      watcher = watchDir(workdir, { recursive: true }, (_eventType, filename) => {
        if (stopped) return;
        if (shouldCountWorkspaceEvent({ workdir, outDir, filename, platform })) {
          onActivity();
        }
      });
      watcher.on("error", recover);
      healthy = true;
    } catch {
      recover();
    }
  };

  open();

  return {
    isHealthy: () => healthy,
    stop() {
      stopped = true;
      if (reopenTimer) {
        clearTimeout(reopenTimer);
        reopenTimer = null;
      }
      closeWatcher();
    },
  };
}

export function computeLinuxPollIntervalMs(stallMs) {
  if (stallMs <= 0) return LINUX_MAX_POLL_INTERVAL_MS;
  return Math.min(
    LINUX_MAX_POLL_INTERVAL_MS,
    Math.max(LINUX_MIN_POLL_INTERVAL_MS, Math.floor(stallMs / 3)),
  );
}

function createLinuxPollingMonitor({
  workdir,
  outDir,
  stallMs,
  onActivity,
  onUnhealthy,
  autoStart = true,
  captureGit = captureLinuxGitActivitySnapshot,
  captureWalk = captureNonGitActivitySnapshot,
}) {
  const excludedPaths = outDir ? [outDir] : [];
  const pollMs = computeLinuxPollIntervalMs(stallMs);
  let stopped = false;
  let healthy = false;
  let mode = null;
  let lastSnapshot = null;
  let inFlightPoll = null;
  let timer = null;

  const markUnhealthy = () => {
    healthy = false;
    if (onUnhealthy) onUnhealthy();
  };

  const takeSnapshot = async () => {
    if (mode === "git") return captureGit(workdir, excludedPaths);
    if (mode === "walk") return captureWalk(workdir, excludedPaths);
    const gitSnap = await captureGit(workdir, excludedPaths);
    if (gitSnap !== null) {
      mode = "git";
      return gitSnap;
    }
    const walkSnap = captureWalk(workdir, excludedPaths);
    if (walkSnap !== null) {
      mode = "walk";
      return walkSnap;
    }
    return null;
  };

  const compareSnapshot = async () => {
    try {
      const next = await takeSnapshot();
      if (stopped) return;
      if (next === null) {
        markUnhealthy();
        return;
      }
      if (lastSnapshot === null) {
        lastSnapshot = next;
        healthy = true;
        return;
      }
      healthy = true;
      if (next !== lastSnapshot) {
        lastSnapshot = next;
        onActivity();
      }
    } catch {
      if (!stopped) markUnhealthy();
    }
  };

  const pollOnce = () => {
    if (stopped) return Promise.resolve();
    inFlightPoll ??= compareSnapshot().finally(() => {
      inFlightPoll = null;
    });
    return inFlightPoll;
  };

  if (autoStart) {
    pollOnce();
    timer = setInterval(() => {
      pollOnce();
    }, pollMs);
    timer.unref();
  }

  return {
    isHealthy: () => healthy,
    pollNow: pollOnce,
    stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}

export function createWorkspaceMonitor(options) {
  const platform = options.platform ?? process.platform;
  const canonicalWorkdir = canonicalPath(options.workdir);
  const canonicalOutDir = options.outDir ? canonicalPath(options.outDir) : null;

  if (platform === "win32" || platform === "darwin") {
    return createFsWatchMonitor({
      ...options,
      workdir: canonicalWorkdir,
      outDir: canonicalOutDir,
      platform,
    });
  }
  return createLinuxPollingMonitor({
    ...options,
    workdir: canonicalWorkdir,
    outDir: canonicalOutDir,
  });
}
