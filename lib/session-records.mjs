import fs from "node:fs";
import path from "node:path";

import { ensurePrivateDir, readJson, writeJsonAtomic } from "./json-store.mjs";
import { harnessPaths } from "./paths.mjs";

const SESSION_SCHEMA = "cli-harness.session.v1";
const SENSITIVE_FILE_RE = /^(?:auth\.json|\.?credentials?(?:\.[^.]+)?)$/i;
const SAFE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const SAFE_ORCHESTRATOR_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SAFE_STATUS_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const WINDOWS_RESERVED_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

function isFiniteNumber(candidate) {
  return typeof candidate === "number" && Number.isFinite(candidate);
}

function nullableString(candidate) {
  return typeof candidate === "string" ? candidate : null;
}

function stringOrEmpty(candidate) {
  return typeof candidate === "string" ? candidate : "";
}

export function isValidSlug(slug) {
  if (typeof slug !== "string" || !SAFE_SLUG_RE.test(slug)) return false;
  if (slug === "." || slug === ".." || slug.includes("..") || slug.endsWith(".")) return false;
  const stem = slug.split(".")[0].toLowerCase();
  return !WINDOWS_RESERVED_NAMES.has(stem);
}

function slugifySegment(rawText, maxLength, fallback) {
  const cleaned = String(rawText ?? "")
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");
  return cleaned || fallback;
}

export function buildSlug(cwd, title) {
  const folderName = typeof cwd === "string" && cwd.trim().length > 0 ? path.basename(path.resolve(cwd)) : "";
  const folderPart = slugifySegment(folderName, 40, "session");
  const titlePart = slugifySegment(title, 60, "work");
  const combined = `${folderPart}--${titlePart}`;
  return isValidSlug(combined) ? combined : "session--work";
}

function normalizeSessionRecord(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("writeSession expects a session record object");
  }
  if (!isValidSlug(input.slug)) {
    throw new RangeError(`Invalid session slug: ${String(input.slug)}`);
  }

  const orchestrator =
    typeof input.orchestrator === "string" && SAFE_ORCHESTRATOR_RE.test(input.orchestrator)
      ? input.orchestrator
      : "generic";
  const status =
    typeof input.status === "string" && SAFE_STATUS_RE.test(input.status)
      ? input.status
      : "active";
  const now = Date.now();
  const startedAt = isFiniteNumber(input.startedAt) ? input.startedAt : now;
  const updatedAt = isFiniteNumber(input.updatedAt) ? input.updatedAt : now;

  return {
    schema: SESSION_SCHEMA,
    slug: input.slug,
    orchestrator,
    sessionId: nullableString(input.sessionId),
    titleEn: stringOrEmpty(input.titleEn),
    titleAr: nullableString(input.titleAr),
    summaryEn: stringOrEmpty(input.summaryEn),
    summaryAr: stringOrEmpty(input.summaryAr),
    cwd: nullableString(input.cwd),
    branch: nullableString(input.branch),
    status,
    checklistPath: nullableString(input.checklistPath),
    startedAt,
    updatedAt,
  };
}

function isValidPersistedSession(parsed, expectedSlug) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (parsed.schema !== SESSION_SCHEMA) return false;
  if (!isValidSlug(parsed.slug) || parsed.slug !== expectedSlug) return false;
  if (typeof parsed.orchestrator !== "string" || !SAFE_ORCHESTRATOR_RE.test(parsed.orchestrator)) return false;
  if (typeof parsed.status !== "string" || !SAFE_STATUS_RE.test(parsed.status)) return false;
  if (!isFiniteNumber(parsed.startedAt) || !isFiniteNumber(parsed.updatedAt)) return false;
  return true;
}

export function writeSession(record, env = process.env) {
  const normalized = normalizeSessionRecord(record);
  const sessionsDir = ensurePrivateDir(harnessPaths(env).sessions, { env });
  const targetPath = path.resolve(sessionsDir, `${normalized.slug}.json`);
  if (path.dirname(targetPath) !== sessionsDir) {
    throw new RangeError(`Unsafe session path escapes sessions directory: ${normalized.slug}`);
  }
  writeJsonAtomic(targetPath, normalized, { env });
  return normalized;
}

export function readSessions(env = process.env) {
  const sessionsDir = harnessPaths(env).sessions;
  let entries;
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }

  const sessions = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json") || SENSITIVE_FILE_RE.test(entry.name)) continue;
    const expectedSlug = entry.name.slice(0, -".json".length);
    const parsed = readJson(path.join(sessionsDir, entry.name));
    if (isValidPersistedSession(parsed, expectedSlug)) {
      sessions.push(parsed);
    }
  }
  sessions.sort((left, right) => right.updatedAt - left.updatedAt || left.slug.localeCompare(right.slug));
  return sessions;
}
