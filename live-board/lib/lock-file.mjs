import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { dirname } from "node:path";

import { ensurePrivateDir, writeJsonAtomic } from "../../lib/json-store.mjs";
import { assertWritablePath } from "../../lib/paths.mjs";

const IS_WINDOWS = process.platform === "win32";
const PRIVATE_FILE_MODE = 0o600;

function isFiniteNumber(candidate) {
  return typeof candidate === "number" && Number.isFinite(candidate);
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function writeLockFile(lockPath, env) {
  assertWritablePath(lockPath, env);
  ensurePrivateDir(dirname(lockPath), { env });
  const nonce = randomBytes(8).toString("hex");
  const fd = fs.openSync(lockPath, "wx", PRIVATE_FILE_MODE);
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, nonce, at: Date.now() }), "utf8");
    if (!IS_WINDOWS) {
      fs.fchmodSync(fd, PRIVATE_FILE_MODE);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { lockPath, nonce };
}

function isLockStale(lockPath, staleMs) {
  try {
    const holder = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    const holderDead = Number.isInteger(holder?.pid) && holder.pid !== process.pid && !isPidAlive(holder.pid);
    const expired = isFiniteNumber(holder?.at) && Date.now() - holder.at > staleMs;
    return holderDead || expired;
  } catch {
    try {
      return Date.now() - fs.statSync(lockPath).mtimeMs > staleMs;
    } catch {
      return false;
    }
  }
}

function removeQuietly(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Best-effort cleanup when a lock or temp sentinel was already removed.
  }
}

function tryAtomicStaleTakeover(lockPath, staleMs, env) {
  const takeoverPath = `${lockPath}.takeover`;
  let takeoverLock;
  try {
    takeoverLock = writeLockFile(takeoverPath, env);
  } catch (err) {
    if (err?.code === "EEXIST" && isLockStale(takeoverPath, staleMs)) {
      removeQuietly(takeoverPath);
    }
    return null;
  }

  const nonce = randomBytes(8).toString("hex");
  try {
    if (!isLockStale(lockPath, staleMs)) return null;
    writeJsonAtomic(lockPath, { pid: process.pid, nonce, at: Date.now() }, { env });
    return { lockPath, nonce };
  } catch {
    return null;
  } finally {
    releaseLockSync(takeoverLock);
  }
}

export async function acquireLock(lockPath, options = {}) {
  const { waitMs = 5_000, staleMs = 30_000, env = process.env } = options;
  const deadline = Date.now() + waitMs;
  while (true) {
    try {
      return writeLockFile(lockPath, env);
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      if (isLockStale(lockPath, staleMs)) {
        const takenOver = tryAtomicStaleTakeover(lockPath, staleMs, env);
        if (takenOver) return takenOver;
      }
      if (Date.now() >= deadline) return null;
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
  }
}

export function releaseLockSync(lock) {
  if (!lock || typeof lock.lockPath !== "string" || typeof lock.nonce !== "string") return;
  try {
    const current = JSON.parse(fs.readFileSync(lock.lockPath, "utf8"));
    if (current?.nonce !== lock.nonce) return;
    fs.unlinkSync(lock.lockPath);
  } catch {
    // Lock file was already removed or replaced.
  }
}
