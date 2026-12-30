import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ensurePrivateDir, writeFileAtomic } from "../json-store.mjs";
import { harnessPaths } from "../paths.mjs";
import { RelayUsageError } from "./args.mjs";

const IS_WINDOWS = process.platform === "win32";
const PRIVATE_FILE_MODE = 0o600;

export function generateRunId(startedAtMs = Date.now()) {
  return `${startedAtMs}-${process.pid}-${randomBytes(4).toString("hex")}`;
}

export function buildArtifactPaths(outDir) {
  const resolvedOutDir = path.resolve(outDir);
  return {
    outDir: resolvedOutDir,
    brief: path.join(resolvedOutDir, "brief.txt"),
    stdout: path.join(resolvedOutDir, "stdout.log"),
    stderr: path.join(resolvedOutDir, "stderr.log"),
    workerLog: path.join(resolvedOutDir, "worker.log"),
    lastMessage: path.join(resolvedOutDir, "last-message.txt"),
    result: path.join(resolvedOutDir, "result.json"),
  };
}

export function planRunPaths(opts, runId, env = process.env) {
  const outDir = opts.outDir !== null ? opts.outDir : path.join(harnessPaths(env).runs, runId);
  return {
    ...buildArtifactPaths(outDir),
    isDefaultOutDir: opts.outDir === null,
  };
}

export function chmodPrivateBestEffort(filePath) {
  if (IS_WINDOWS) return;
  try {
    fs.chmodSync(filePath, PRIVATE_FILE_MODE);
  } catch {
    // Best-effort permission tightening; file may not exist on all outcomes.
  }
}

export function listRelayArtifactPaths(paths) {
  return [
    paths.brief,
    paths.stdout,
    paths.stderr,
    paths.workerLog,
    paths.lastMessage,
    paths.result,
  ];
}

export function prepareRunDir(plannedPaths, brief, runId, env = process.env) {
  let effectivePaths = plannedPaths;
  let fallbackWarning = null;

  try {
    ensurePrivateDir(plannedPaths.outDir, { env });
  } catch (err) {
    if (err?.code === "ERR_TEST_GUARD_REAL_HOME") throw err;
    if (!plannedPaths.isDefaultOutDir) {
      throw new RelayUsageError(`cannot create --out-dir "${plannedPaths.outDir}": ${err.message}`);
    }
    const fallbackOutDir = fs.mkdtempSync(path.join(os.tmpdir(), `cli-harness-${runId}-`));
    effectivePaths = { ...buildArtifactPaths(fallbackOutDir), isDefaultOutDir: false };
    fallbackWarning =
      `relay: warning: could not create default output folder "${plannedPaths.outDir}" (${err.message}); using "${fallbackOutDir}"`;
  }

  // A reused output folder must not lend this run the previous run's answer.
  fs.rmSync(effectivePaths.result, { force: true });
  fs.rmSync(effectivePaths.lastMessage, { force: true });
  writeFileAtomic(effectivePaths.brief, brief, { env });
  writeFileAtomic(effectivePaths.stdout, "", { env });
  writeFileAtomic(effectivePaths.stderr, "", { env });
  writeFileAtomic(effectivePaths.workerLog, "", { env });

  return { paths: effectivePaths, fallbackWarning };
}
