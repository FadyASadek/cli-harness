import fs from "node:fs";
import path from "node:path";

import { readJson, writeFileAtomic } from "../json-store.mjs";
import { assertWritablePath } from "../paths.mjs";
import { canonicalPathKey, pathDepth, readExistingFileInfo, rmdirIfEmpty, unlinkQuietly } from "./fs-ops.mjs";

export const JOURNAL_SCHEMA = "cli-harness.journal.v1";
const RUNNING_INSTALLER_MAX_AGE_MS = 10 * 60 * 1000;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

// A journal exists only while an installer works, so one that is left over marks a run that was killed.
export function findInterruptedRuns(paths) {
  let entries;
  try {
    entries = fs.readdirSync(paths.backups, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(paths.backups, entry.name, "journal.json"))
    .filter((journalPath) => fs.existsSync(journalPath))
    .map((journalPath) => ({ journalPath, journal: readJson(journalPath) }))
    .filter(({ journal }) => journal?.schema === JOURNAL_SCHEMA)
    .sort((left, right) => right.journal.startedAt.localeCompare(left.journal.startedAt));
}

function assertInstallerStopped(journal) {
  const ageMs = Date.now() - Date.parse(journal.startedAt);
  if (ageMs < RUNNING_INSTALLER_MAX_AGE_MS && isPidAlive(journal.pid)) {
    const err = new Error(`Another CLi-Harness installer is still running (PID ${journal.pid}). Wait until it ends.`);
    err.code = "ERR_INSTALLER_RUNNING";
    throw err;
  }
}

function undoCreate({ realPath, sha256 }) {
  const current = readExistingFileInfo(realPath);
  if (!current) return true;
  if (current.sha256 !== sha256) return false;
  unlinkQuietly(realPath);
  return true;
}

function restoreFromBackup({ realPath, backupPath, mode }, writtenSha256, env) {
  const backup = readExistingFileInfo(backupPath);
  if (!backup) return true;
  const current = readExistingFileInfo(realPath);
  if (current?.sha256 === backup.sha256) return true;
  if (current && current.sha256 !== writtenSha256) return false;
  writeFileAtomic(realPath, backup.bytes, { mode, env });
  return true;
}

function undoManifest({ manifestPath, manifestSha256 }, backup, env) {
  if (!backup) {
    unlinkQuietly(manifestPath);
    return;
  }
  const current = readExistingFileInfo(manifestPath);
  restoreFromBackup(backup, current?.sha256 ?? manifestSha256, env);
}

function undoInterruptedRun({ journalPath, journal }, paths, env) {
  const backupByKey = new Map(journal.backups.map((entry) => [canonicalPathKey(entry.realPath), entry]));
  const kept = [];

  for (const op of [...journal.operations].reverse()) {
    assertWritablePath(op.realPath, env);
    const backup = backupByKey.get(canonicalPathKey(op.realPath));
    const undone = op.kind === "create" ? undoCreate(op) : restoreFromBackup(backup, op.sha256, env);
    if (!undone) kept.push(op.realPath);
  }
  if (journal.manifestPath) {
    undoManifest(journal, backupByKey.get(canonicalPathKey(journal.manifestPath)), env);
  }

  if (kept.length === 0) {
    for (const entry of journal.backups) unlinkQuietly(entry.backupPath);
    unlinkQuietly(path.join(path.dirname(journalPath), "backup-index.json"));
  }
  unlinkQuietly(journalPath);

  const backupDir = path.dirname(journalPath);
  const emptyDirs = [path.join(backupDir, "files"), backupDir, paths.backups, ...journal.missingDirs];
  for (const dirPath of emptyDirs.sort((left, right) => pathDepth(right) - pathDepth(left))) {
    rmdirIfEmpty(dirPath, env);
  }
  return kept.map((realPath) => ({ realPath, backupDir }));
}

/** Returns the files that somebody changed after the interruption; they and their backups are left alone. */
export function undoInterruptedRuns({ paths, env = process.env }) {
  const runs = findInterruptedRuns(paths);
  for (const { journal } of runs) assertInstallerStopped(journal);
  return runs.flatMap((run) => undoInterruptedRun(run, paths, env));
}
