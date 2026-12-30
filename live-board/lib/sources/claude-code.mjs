import fs from "node:fs";
import { basename, join } from "node:path";

import { readJson } from "../../../lib/json-store.mjs";
import { loadOrchestrators } from "../../../lib/orchestrators.mjs";
import { userHome } from "../../../lib/paths.mjs";

const FILETIME_EPOCH_DIFF_MS = 11_644_473_600_000;
const FILETIME_EPOCH_DIFF_TICKS = 116_444_736_000_000_000n;
const TICKS_PER_MS_BIGINT = 10_000n;
const PROC_START_TOLERANCE_MS = 2_000;
const STARTED_AT_EARLY_MS = 60_000;
const STARTED_AT_LATE_MS = 2_000;

export const id = "claude-code";
export const priority = 20;
export const badge =
  loadOrchestrators().find((adapter) => adapter.id === "claude-code")?.badge ?? {
    label: "Custom",
    color: "#64748b",
  };

function isFiniteNumber(candidate) {
  return typeof candidate === "number" && Number.isFinite(candidate);
}

function isSensitiveFile(fileName) {
  const lower = fileName.toLowerCase();
  return (
    !lower.endsWith(".json") ||
    lower === "auth.json" ||
    lower.endsWith(".key") ||
    lower.includes("credential")
  );
}

export function filetimeToEpochMs(procStart) {
  if (typeof procStart === "string" && /^\d+$/.test(procStart.trim())) {
    const ticks = BigInt(procStart.trim());
    if (ticks < FILETIME_EPOCH_DIFF_TICKS) return null;
    return Number((ticks - FILETIME_EPOCH_DIFF_TICKS) / TICKS_PER_MS_BIGINT);
  }
  if (isFiniteNumber(procStart) && procStart > 0) {
    const ms = Math.round(procStart / 10_000) - FILETIME_EPOCH_DIFF_MS;
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  return null;
}

export function isClaudeSessionLive(record, processes, platform = process.platform) {
  if (!(processes instanceof Map)) return false;
  if (!Number.isInteger(record?.pid) || record.pid <= 0) return false;
  const proc = processes.get(record.pid);
  if (!proc || !isFiniteNumber(proc.createdAt)) return false;

  // FILETIME procStart exists only on Windows; macOS and Linux verify liveness via PID + startedAt window.
  if (platform === "win32" && record.procStart !== undefined && record.procStart !== null) {
    const procStartMs = filetimeToEpochMs(record.procStart);
    if (procStartMs !== null) {
      return Math.abs(proc.createdAt - procStartMs) <= PROC_START_TOLERANCE_MS;
    }
  }

  if (isFiniteNumber(record.startedAt)) {
    return (
      proc.createdAt <= record.startedAt + STARTED_AT_LATE_MS &&
      proc.createdAt >= record.startedAt - STARTED_AT_EARLY_MS
    );
  }
  return false;
}

function readRawClaudeRecords(env) {
  const sessionsDir = join(userHome(env), ".claude", "sessions");
  let entries;
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const records = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || isSensitiveFile(entry.name)) continue;
    const parsed = readJson(join(sessionsDir, entry.name));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    if (typeof parsed.sessionId !== "string" || !parsed.sessionId) continue;

    records.push({
      pid: Number.isInteger(parsed.pid) ? parsed.pid : null,
      sessionId: parsed.sessionId,
      cwd: typeof parsed.cwd === "string" ? parsed.cwd : null,
      startedAt: isFiniteNumber(parsed.startedAt) ? parsed.startedAt : null,
      updatedAt: isFiniteNumber(parsed.updatedAt) ? parsed.updatedAt : null,
      status: typeof parsed.status === "string" ? parsed.status.trim().toLowerCase() : null,
      procStart: parsed.procStart ?? null,
      name: typeof parsed.name === "string" ? parsed.name : typeof parsed.title === "string" ? parsed.title : null,
    });
  }
  return records;
}

function deduplicateRecords(rawRecords, processes, platform) {
  const bestById = new Map();
  for (const record of rawRecords) {
    const live = isClaudeSessionLive(record, processes, platform);
    const rankTime = isFiniteNumber(record.updatedAt)
      ? record.updatedAt
      : isFiniteNumber(record.startedAt)
        ? record.startedAt
        : 0;
    const prev = bestById.get(record.sessionId);
    if (!prev || (live && !prev.live) || (live === prev.live && rankTime > prev.rankTime)) {
      bestById.set(record.sessionId, { record, live, rankTime });
    }
  }
  return [...bestById.values()].sort((left, right) => left.record.sessionId.localeCompare(right.record.sessionId));
}

function mapClaudeStatus(rawStatus) {
  return rawStatus === "idle" ? "idle" : "active";
}

export function read({ env = process.env, processes = null, now = Date.now(), platform = process.platform } = {}) {
  const rawRecords = readRawClaudeRecords(env);
  const deduped = deduplicateRecords(rawRecords, processes, platform);
  const liveSessionIds = new Set();
  const sessions = [];

  for (const { record, live } of deduped) {
    if (live) liveSessionIds.add(record.sessionId);
    const fallbackTitle = record.name || (record.cwd ? basename(record.cwd) : record.sessionId);
    const updatedAt = isFiniteNumber(record.updatedAt)
      ? record.updatedAt
      : isFiniteNumber(record.startedAt)
        ? record.startedAt
        : now;

    sessions.push({
      orchestrator: id,
      sessionId: record.sessionId,
      titleEn: fallbackTitle,
      titleAr: null,
      summaryEn: null,
      summaryAr: null,
      cwd: record.cwd,
      branch: null,
      status: mapClaudeStatus(record.status),
      startedAt: isFiniteNumber(record.startedAt) ? record.startedAt : now,
      updatedAt,
      authoritative: false,
      discoverable: live,
      aliases: [record.name, fallbackTitle].filter(Boolean),
    });
  }

  return {
    sessions,
    workers: [],
    livenessScope: {
      orchestrator: id,
      checked: processes instanceof Map,
      liveSessionIds,
    },
  };
}
