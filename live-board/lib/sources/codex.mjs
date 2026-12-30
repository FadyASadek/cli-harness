import fs from "node:fs";
import { basename, join, resolve, sep } from "node:path";

import { loadOrchestrators } from "../../../lib/orchestrators.mjs";
import { userHome } from "../../../lib/paths.mjs";
import { normalizePathKey } from "../checklist.mjs";

const ROLLOUT_MAX_HEAD_BYTES = 1024 * 1024;
const ROLLOUT_HEAD_CHUNK_BYTES = 16 * 1024;
const ROLLOUT_TAIL_BYTES = 64 * 1024;
const ROLLOUT_WINDOW_MS = 24 * 60 * 60 * 1000;
const CODEX_ACTIVE_THRESHOLD_MS = 10 * 60 * 1000;
const MAX_WALK_DEPTH = 6;
const MAX_INDEX_BYTES = 16 * 1024 * 1024;

export const id = "codex";
export const priority = 30;
export const badge =
  loadOrchestrators().find((adapter) => adapter.id === "codex")?.badge ?? {
    label: "Custom",
    color: "#64748b",
  };

const codexIndexCache = new Map();
const rolloutMetaCache = new Map();

function isFiniteNumber(candidate) {
  return typeof candidate === "number" && Number.isFinite(candidate);
}

function parseTimestampMs(raw, fallback) {
  if (isFiniteNumber(raw)) return raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function readCodexIndex(codexDir) {
  const indexPath = resolve(join(codexDir, "session_index.jsonl"));
  const cacheKey = normalizePathKey(indexPath);
  let stat;
  try {
    stat = fs.statSync(indexPath);
  } catch {
    codexIndexCache.delete(cacheKey);
    return new Map();
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_INDEX_BYTES) {
    codexIndexCache.delete(cacheKey);
    return new Map();
  }

  const cached = codexIndexCache.get(cacheKey);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.namesById;
  }

  let content;
  try {
    content = fs.readFileSync(indexPath, "utf8");
  } catch {
    codexIndexCache.delete(cacheKey);
    return new Map();
  }

  const namesById = new Map();
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const entryId = parsed.id ?? parsed.session_id ?? parsed.sessionId;
    const title = parsed.thread_name ?? parsed.name ?? parsed.title;
    if (typeof entryId === "string" && entryId && typeof title === "string" && title.trim()) {
      namesById.set(entryId, title.trim());
    }
  }
  codexIndexCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, namesById });
  return namesById;
}

function readBoundedFirstLine(fd, fileSize) {
  const headChunks = [];
  let headOffset = 0;
  let bytesRead = 0;
  let newlineFound = false;

  while (headOffset < ROLLOUT_MAX_HEAD_BYTES && headOffset < fileSize) {
    const chunkLen = Math.min(ROLLOUT_HEAD_CHUNK_BYTES, ROLLOUT_MAX_HEAD_BYTES - headOffset, fileSize - headOffset);
    const chunk = Buffer.allocUnsafe(chunkLen);
    const readNow = fs.readSync(fd, chunk, 0, chunkLen, headOffset);
    if (readNow <= 0) break;
    bytesRead += readNow;
    headOffset += readNow;

    const slice = chunk.subarray(0, readNow);
    const nlInChunk = slice.indexOf(0x0a);
    if (nlInChunk !== -1) {
      headChunks.push(slice.subarray(0, nlInChunk));
      newlineFound = true;
      break;
    }
    headChunks.push(slice);
  }

  // First line exceeded the 1 MB safety cap without terminating: skip corrupt file.
  if (!newlineFound && headOffset < fileSize) return null;
  return {
    firstLine: Buffer.concat(headChunks).toString("utf8").replace(/\r$/, ""),
    bytesRead,
  };
}

// Reads only the first line (<= 1 MB) and the last 64 KB so huge rollouts stay bounded in memory.
export function readRolloutHeadAndTail(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return null;
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return null;
    const birthtimeMs = stat.birthtimeMs || stat.mtimeMs;

    if (stat.size <= ROLLOUT_TAIL_BYTES) {
      const buf = Buffer.allocUnsafe(stat.size);
      const bytesRead = fs.readSync(fd, buf, 0, stat.size, 0);
      const slice = buf.subarray(0, bytesRead);
      const nlIdx = slice.indexOf(0x0a);
      const firstLine = (nlIdx === -1 ? slice : slice.subarray(0, nlIdx)).toString("utf8").replace(/\r$/, "");
      return {
        firstLine,
        tailText: slice.toString("utf8"),
        tailTruncatedStart: false,
        bytesRead,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        birthtimeMs,
      };
    }

    const head = readBoundedFirstLine(fd, stat.size);
    if (!head) return null;

    const tailOffset = Math.max(0, stat.size - ROLLOUT_TAIL_BYTES);
    const tailBuf = Buffer.allocUnsafe(stat.size - tailOffset);
    const tailRead = fs.readSync(fd, tailBuf, 0, tailBuf.length, tailOffset);

    return {
      firstLine: head.firstLine,
      tailText: tailBuf.subarray(0, tailRead).toString("utf8"),
      tailTruncatedStart: tailOffset > 0,
      bytesRead: head.bytesRead + tailRead,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      birthtimeMs,
    };
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error on read-only handle.
    }
  }
}

function inspectCodexTail(tailText, tailTruncatedStart) {
  const lines = tailText.split(/\r?\n/);
  const startIndex = tailTruncatedStart && lines.length > 1 ? 1 : 0;
  let model = null;
  let cwd = null;
  let terminalStatus = null;

  for (let index = startIndex; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const payload = parsed.payload && typeof parsed.payload === "object" ? parsed.payload : parsed;

    if (typeof payload.model === "string" && payload.model) model = payload.model;
    if (typeof payload.cwd === "string" && payload.cwd) cwd = payload.cwd;

    if (parsed.type === "event_msg" && typeof payload.type === "string") {
      if (payload.type === "task_complete") terminalStatus = "completed";
      else if (payload.type === "turn_aborted" || payload.type === "error") terminalStatus = "failed";
      else terminalStatus = null;
    } else if (parsed.type === "turn_context" || parsed.type === "response_item") {
      terminalStatus = null;
    }
  }
  return { model, cwd, terminalStatus };
}

function walkRolloutFiles(rootDir, cutoffMs, results, depth = 0) {
  if (depth > MAX_WALK_DEPTH) return;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      walkRolloutFiles(fullPath, cutoffMs, results, depth + 1);
      continue;
    }
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (!lower.startsWith("rollout-") || !lower.endsWith(".jsonl") || lower.includes("credential")) continue;

    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    if (stat.mtimeMs >= cutoffMs) {
      results.push({ path: fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
    }
  }
}

function parseCodexRolloutMeta(filePath) {
  const sample = readRolloutHeadAndTail(filePath);
  if (!sample || !sample.firstLine.trim()) return null;

  let firstObj;
  try {
    firstObj = JSON.parse(sample.firstLine);
  } catch {
    return null;
  }
  if (!firstObj || typeof firstObj !== "object" || Array.isArray(firstObj)) return null;

  const meta = firstObj.payload && typeof firstObj.payload === "object" ? firstObj.payload : firstObj;
  const sessionId =
    typeof meta.id === "string" && meta.id ? meta.id : typeof firstObj.id === "string" ? firstObj.id : null;
  if (!sessionId) return null;

  const tail = inspectCodexTail(sample.tailText, sample.tailTruncatedStart);
  const cwd =
    tail.cwd || (typeof meta.cwd === "string" ? meta.cwd : typeof firstObj.cwd === "string" ? firstObj.cwd : null);
  const branch =
    typeof meta.git?.branch === "string"
      ? meta.git.branch
      : typeof firstObj.git?.branch === "string"
        ? firstObj.git.branch
        : null;
  const originator =
    typeof meta.originator === "string"
      ? meta.originator
      : typeof firstObj.originator === "string"
        ? firstObj.originator
        : null;
  const model = tail.model || (typeof meta.model === "string" ? meta.model : null);
  const startedAt = parseTimestampMs(meta.timestamp ?? firstObj.timestamp, sample.birthtimeMs);

  return {
    sessionId,
    originator,
    cwd,
    branch,
    model,
    startedAt,
    updatedAt: sample.mtimeMs,
    terminalStatus: tail.terminalStatus,
  };
}

function loadCachedRolloutMeta(entry) {
  const cacheKey = normalizePathKey(entry.path);
  const cached = rolloutMetaCache.get(cacheKey);
  if (cached && cached.mtimeMs === entry.mtimeMs && cached.size === entry.size) {
    return cached.meta;
  }
  const meta = parseCodexRolloutMeta(entry.path);
  rolloutMetaCache.set(cacheKey, { mtimeMs: entry.mtimeMs, size: entry.size, meta });
  return meta;
}

function pruneRolloutCache(codexSessionsDir, seenKeys) {
  const dirKey = normalizePathKey(codexSessionsDir);
  const prefix = dirKey.endsWith(sep) ? dirKey : `${dirKey}${sep}`;
  for (const key of rolloutMetaCache.keys()) {
    if (key.startsWith(prefix) && !seenKeys.has(key)) {
      rolloutMetaCache.delete(key);
    }
  }
}

function buildExecWorker(execRun, now) {
  const isFinished = execRun.terminalStatus !== null || now - execRun.updatedAt >= CODEX_ACTIVE_THRESHOLD_MS;
  const status = execRun.terminalStatus || (isFinished ? "completed" : "running");
  const label = status === "failed" ? "failed" : status === "completed" ? "finished" : "running";
  const folderName = execRun.cwd ? basename(execRun.cwd) : null;

  return {
    schema: "cli-harness.run.v1",
    runId: `codex-exec-${execRun.sessionId}`,
    hostId: null,
    orchestrator: id,
    sessionId: null,
    workerId: id,
    tier: null,
    model: execRun.model,
    titleEn: execRun.titleEn || (folderName ? `codex exec (${folderName})` : "codex exec"),
    titleAr: null,
    cwd: execRun.cwd,
    branch: execRun.branch,
    outDir: null,
    readOnly: false,
    relayPid: null,
    relayStartId: null,
    relayCreatedAt: null,
    workerPid: null,
    workerStartId: null,
    workerCreatedAt: null,
    workerName: null,
    spawnedAt: null,
    startedAt: execRun.startedAt,
    lastActivityAt: execRun.updatedAt,
    stallMinutes: null,
    hardTimeoutMs: null,
    status,
    finishedAt: isFinished ? execRun.updatedAt : null,
    exitCode: null,
    timeoutReason: null,
    relayMissingSince: null,
    terminateRefused: false,
    label,
    workingSetMb: null,
    endCommand: null,
    foreignHost: false,
  };
}

export function read({ env = process.env, now = Date.now() } = {}) {
  const codexDir = join(userHome(env), ".codex");
  const codexSessionsDir = resolve(join(codexDir, "sessions"));
  const fileEntries = [];
  walkRolloutFiles(codexSessionsDir, now - ROLLOUT_WINDOW_MS, fileEntries);

  const seenKeys = new Set(fileEntries.map((entry) => normalizePathKey(entry.path)));
  pruneRolloutCache(codexSessionsDir, seenKeys);

  const liveSessionIds = new Set();
  if (fileEntries.length === 0) {
    return { sessions: [], workers: [], livenessScope: { orchestrator: id, checked: true, liveSessionIds } };
  }

  const indexNames = readCodexIndex(codexDir);
  const sessionsById = new Map();
  const execWorkersById = new Map();

  for (const entry of fileEntries) {
    const meta = loadCachedRolloutMeta(entry);
    if (!meta) continue;
    const record = { ...meta, titleEn: indexNames.get(meta.sessionId) ?? null };
    const targetMap = record.originator === "codex_exec" ? execWorkersById : sessionsById;
    const prev = targetMap.get(record.sessionId);
    if (!prev || record.updatedAt >= prev.updatedAt) {
      targetMap.set(record.sessionId, record);
    }
  }

  const sessions = [...sessionsById.values()]
    .sort((left, right) => left.sessionId.localeCompare(right.sessionId))
    .map((record) => {
      const isLive = now - record.updatedAt < CODEX_ACTIVE_THRESHOLD_MS;
      if (isLive) liveSessionIds.add(record.sessionId);
      const fallbackTitle = record.titleEn || (record.cwd ? basename(record.cwd) : record.sessionId);
      return {
        orchestrator: id,
        sessionId: record.sessionId,
        titleEn: fallbackTitle,
        titleAr: null,
        summaryEn: null,
        summaryAr: null,
        cwd: record.cwd,
        branch: record.branch,
        status: isLive ? "active" : "idle",
        startedAt: record.startedAt,
        updatedAt: record.updatedAt,
        authoritative: false,
        discoverable: true,
        aliases: [record.titleEn, fallbackTitle].filter(Boolean),
      };
    });

  const workers = [...execWorkersById.values()]
    .sort((left, right) => left.sessionId.localeCompare(right.sessionId))
    .map((execRun) => buildExecWorker(execRun, now));

  return {
    sessions,
    workers,
    livenessScope: { orchestrator: id, checked: true, liveSessionIds },
  };
}
