import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ensurePrivateDir, writeFileAtomic, writeJsonAtomic } from "../json-store.mjs";
import { assertWritablePath } from "../paths.mjs";
import {
  assertTargetWritable,
  canonicalPathKey,
  collectMissingDirsForDir,
  collectMissingParentDirs,
} from "./fs-ops.mjs";

const JOURNAL_SCHEMA = "cli-harness.journal.v1";

function formatBackupStamp() {
  const now = new Date();
  const iso = now.toISOString().replaceAll("-", "").replaceAll(":", "").replace(/\.\d+Z$/, "Z");
  return `${iso}-${randomBytes(3).toString("hex")}`;
}

function sanitizeBackupName(filePath, index) {
  const base = path.basename(filePath).replace(/[^A-Za-z0-9._-]/g, "_");
  return `${String(index).padStart(4, "0")}-${base}`;
}

function unlinkQuietly(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

function rmdirIfEmpty(dirPath, env) {
  assertWritablePath(dirPath, env);
  try {
    fs.rmdirSync(dirPath);
  } catch (err) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTEMPTY" && err?.code !== "EEXIST") {
      throw err;
    }
  }
}

function pathDepth(filePath) {
  return path.resolve(filePath).split(path.sep).filter(Boolean).length;
}

function buildBackupPlan(operations, manifestAction, backupFilesDir) {
  const entries = [];
  const seenKeys = new Set();
  const candidates = [];

  for (const op of operations) {
    if (op.kind === "update" || op.kind === "remove") {
      candidates.push(op.realPath);
    }
  }
  if (manifestAction && (manifestAction.kind === "write" || manifestAction.kind === "remove")) {
    candidates.push(manifestAction.path);
  }

  for (const candidatePath of candidates) {
    const key = canonicalPathKey(candidatePath);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    let stat;
    try {
      stat = fs.statSync(candidatePath);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") continue;
      throw err;
    }
    if (!stat.isFile()) continue;
    entries.push({
      realPath: path.resolve(candidatePath),
      backupPath: path.join(backupFilesDir, sanitizeBackupName(candidatePath, entries.length)),
      mode: stat.mode & 0o777,
    });
  }
  return entries;
}

function createDirTracker() {
  const ordered = [];
  const seen = new Set();

  function track(dirs) {
    for (const dirPath of dirs) {
      const key = canonicalPathKey(dirPath);
      if (!seen.has(key)) {
        seen.add(key);
        ordered.push(path.resolve(dirPath));
      }
    }
  }

  return {
    trackMissingParents(filePath) {
      track(collectMissingParentDirs(filePath));
    },
    trackMissingDirs(dirPath) {
      track(collectMissingDirsForDir(dirPath));
    },
    list() {
      return [...ordered];
    },
  };
}

function assertAllTargetsAllowed(env, pathsToCheck) {
  for (const target of pathsToCheck) {
    assertWritablePath(target, env);
  }
}

function rollbackTransaction(state, env) {
  const rollbackErrors = [];

  for (let idx = state.completedBackups.length - 1; idx >= 0; idx -= 1) {
    const backup = state.completedBackups[idx];
    const key = canonicalPathKey(backup.realPath);
    if (!state.mutatedKeys.has(key) && fs.existsSync(backup.realPath)) continue;
    try {
      const originalBytes = fs.readFileSync(backup.backupPath);
      writeFileAtomic(backup.realPath, originalBytes, { mode: backup.mode, env });
    } catch (err) {
      rollbackErrors.push(err);
    }
  }

  for (let idx = state.createdFiles.length - 1; idx >= 0; idx -= 1) {
    try {
      unlinkQuietly(state.createdFiles[idx]);
    } catch (err) {
      rollbackErrors.push(err);
    }
  }

  for (const backup of state.completedBackups) {
    try {
      unlinkQuietly(backup.backupPath);
    } catch (err) {
      rollbackErrors.push(err);
    }
  }
  for (const metaPath of [state.backupIndexPath, state.journalPath]) {
    if (!metaPath) continue;
    try {
      unlinkQuietly(metaPath);
    } catch (err) {
      rollbackErrors.push(err);
    }
  }

  const dirsToRemove = [...state.allCreatedDirs.list()].sort((a, b) => pathDepth(b) - pathDepth(a));
  for (const dirPath of dirsToRemove) {
    try {
      rmdirIfEmpty(dirPath, env);
    } catch (err) {
      rollbackErrors.push(err);
    }
  }
  return rollbackErrors;
}

function runBackupPhase({ backupPlan, state, step, env }) {
  for (const entry of backupPlan) {
    state.allCreatedDirs.trackMissingParents(entry.backupPath);
    step("backup", entry.backupPath);
    const originalBytes = fs.readFileSync(entry.realPath);
    writeFileAtomic(entry.backupPath, originalBytes, { mode: 0o600, env });
    state.completedBackups.push(entry);
  }
}

function runOperationsPhase({ operations, state, step, env }) {
  for (const op of operations) {
    assertTargetWritable(op.realPath, env);
    if (op.kind === "create") {
      state.allCreatedDirs.trackMissingParents(op.realPath);
      state.userCreatedDirs.trackMissingParents(op.realPath);
      step("create", op.realPath);
      writeFileAtomic(op.realPath, op.bytes, { mode: op.mode ?? 0o600, env });
      state.createdFiles.push(op.realPath);
    } else if (op.kind === "update") {
      step("update", op.realPath);
      writeFileAtomic(op.realPath, op.bytes, { mode: op.mode ?? 0o600, env });
      state.mutatedKeys.add(canonicalPathKey(op.realPath));
    } else if (op.kind === "remove") {
      step("remove", op.realPath);
      fs.unlinkSync(op.realPath);
      state.mutatedKeys.add(canonicalPathKey(op.realPath));
    }
  }
}

function runManifestPhase({ manifestAction, state, step, env }) {
  if (!manifestAction) return;
  if (manifestAction.kind === "write") {
    const manifestPath = path.resolve(manifestAction.path);
    const existed = fs.existsSync(manifestPath);
    assertTargetWritable(manifestPath, env);
    state.allCreatedDirs.trackMissingParents(manifestPath);
    state.userCreatedDirs.trackMissingParents(manifestPath);

    const payload = structuredClone(manifestAction.payload);
    const mergedDirs = new Set(payload.createdDirs ?? []);
    for (const dirPath of state.userCreatedDirs.list()) {
      mergedDirs.add(dirPath);
    }
    payload.createdDirs = [...mergedDirs];

    step("manifest", manifestPath);
    writeJsonAtomic(manifestPath, payload, { env });
    if (existed) {
      state.mutatedKeys.add(canonicalPathKey(manifestPath));
    } else {
      state.createdFiles.push(manifestPath);
    }
  } else if (manifestAction.kind === "remove" && fs.existsSync(manifestAction.path)) {
    const manifestPath = path.resolve(manifestAction.path);
    assertTargetWritable(manifestPath, env);
    step("manifest-remove", manifestPath);
    fs.unlinkSync(manifestPath);
    state.mutatedKeys.add(canonicalPathKey(manifestPath));
  }
}

export function executeTransaction({
  env = process.env,
  paths,
  backupLabel = "install",
  operations = [],
  runtimeDirs = [],
  manifestAction = null,
  postRemoveEmptyDirs = [],
  onWriteStep = null,
}) {
  const backupDir = path.join(paths.backups, `${backupLabel}-${formatBackupStamp()}`);
  const backupFilesDir = path.join(backupDir, "files");
  const journalPath = path.join(backupDir, "journal.json");
  const backupIndexPath = path.join(backupDir, "backup-index.json");

  assertAllTargetsAllowed(env, [
    journalPath,
    backupDir,
    ...runtimeDirs,
    ...operations.map((op) => op.realPath),
    ...(manifestAction ? [manifestAction.path] : []),
  ]);

  const backupPlan = buildBackupPlan(operations, manifestAction, backupFilesDir);
  const state = {
    allCreatedDirs: createDirTracker(),
    userCreatedDirs: createDirTracker(),
    completedBackups: [],
    createdFiles: [],
    mutatedKeys: new Set(),
    journalPath,
    backupIndexPath: null,
  };

  let stepIndex = 0;
  function step(phase, targetPath) {
    if (onWriteStep) {
      onWriteStep({ index: stepIndex, phase, path: targetPath });
    }
    stepIndex += 1;
  }

  try {
    state.allCreatedDirs.trackMissingParents(journalPath);
    const journalPayload = {
      schema: JOURNAL_SCHEMA,
      startedAt: new Date().toISOString(),
      backupDir,
      plannedCreates: operations.filter((op) => op.kind === "create").map((op) => op.realPath),
      plannedBackups: backupPlan.map((entry) => ({
        realPath: entry.realPath,
        backupPath: entry.backupPath,
        mode: entry.mode,
      })),
      plannedRuntimeDirs: runtimeDirs.map((dir) => path.resolve(dir)),
    };
    step("journal", journalPath);
    writeJsonAtomic(journalPath, journalPayload, { env });

    runBackupPhase({ backupPlan, state, step, env });

    for (const dirPath of runtimeDirs) {
      if (fs.existsSync(dirPath)) continue;
      state.allCreatedDirs.trackMissingDirs(dirPath);
      state.userCreatedDirs.trackMissingDirs(dirPath);
      step("mkdir", dirPath);
      ensurePrivateDir(dirPath, { env });
    }

    runOperationsPhase({ operations, state, step, env });
    runManifestPhase({ manifestAction, state, step, env });

    if (state.completedBackups.length > 0) {
      state.backupIndexPath = backupIndexPath;
      step("backup-index", backupIndexPath);
      writeJsonAtomic(
        backupIndexPath,
        {
          schema: "cli-harness.backup.v1",
          createdAt: new Date().toISOString(),
          label: backupLabel,
          files: state.completedBackups,
        },
        { env },
      );
    }

    unlinkQuietly(journalPath);

    if (state.completedBackups.length === 0) {
      rmdirIfEmpty(backupFilesDir, env);
      rmdirIfEmpty(backupDir, env);
      rmdirIfEmpty(paths.backups, env);
    }

    const sortedCleanupDirs = [...new Set(postRemoveEmptyDirs.map((d) => path.resolve(d)))].sort(
      (a, b) => pathDepth(b) - pathDepth(a),
    );
    for (const dirPath of sortedCleanupDirs) {
      try {
        rmdirIfEmpty(dirPath, env);
      } catch (err) {
        // Windows refuses to remove a folder that a terminal is open in; an empty folder is no reason to undo everything.
        if (err?.code !== "EBUSY" && err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
      }
    }

    return {
      backupDir: state.completedBackups.length > 0 ? backupDir : null,
      backupCount: state.completedBackups.length,
      totalWriteSteps: stepIndex,
      createdDirs: state.userCreatedDirs.list(),
    };
  } catch (err) {
    const rollbackErrors = rollbackTransaction(state, env);
    if (rollbackErrors.length > 0) {
      err.rollbackErrors = rollbackErrors;
    }
    throw err;
  }
}
