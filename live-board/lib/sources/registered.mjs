import { readSessions } from "../../../lib/session-records.mjs";

const VALID_REGISTERED_STATUSES = new Set(["active", "waiting", "done", "idle"]);

export const id = "registered";
export const priority = 100;
export const badge = null;

function isFiniteNumber(candidate) {
  return typeof candidate === "number" && Number.isFinite(candidate);
}

function toBoardSession(record, now) {
  return {
    slug: record.slug,
    orchestrator: record.orchestrator || "generic",
    sessionId: record.sessionId ?? null,
    titleEn: record.titleEn || null,
    titleAr: record.titleAr ?? null,
    summaryEn: record.summaryEn || null,
    summaryAr: record.summaryAr || null,
    cwd: record.cwd ?? null,
    branch: record.branch ?? null,
    status: VALID_REGISTERED_STATUSES.has(record.status) ? record.status : "active",
    checklistPath: record.checklistPath ?? null,
    startedAt: isFiniteNumber(record.startedAt) ? record.startedAt : now,
    updatedAt: isFiniteNumber(record.updatedAt) ? record.updatedAt : now,
    authoritative: true,
    discoverable: true,
    aliases: [record.slug, record.titleEn, record.titleAr].filter(Boolean),
  };
}

export function read({ env = process.env, now = Date.now() } = {}) {
  const records = readSessions(env);
  return {
    sessions: records.map((record) => toBoardSession(record, now)),
    workers: [],
  };
}
