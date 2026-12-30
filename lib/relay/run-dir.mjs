import { randomBytes } from "node:crypto";
import path from "node:path";

import { harnessPaths } from "../paths.mjs";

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
