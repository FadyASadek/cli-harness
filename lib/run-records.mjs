import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { ensurePrivateDir, readJson, writeJsonAtomic } from "./json-store.mjs";
import { assertWritablePath, harnessPaths } from "./paths.mjs";
import {
  collectDescendants,
  currentHostId,
  queryProcesses,
  sameProcess,
  terminateTree,
} from "./process-table.mjs";

const RUN_SCHEMA = "cli-harness.run.v1";
const DEFAULT_CONFIRM_MS = 5_000;
const DEFAULT_MAX_GAP_MS = 90_000;
const DEFAULT_PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const FALLBACK_EARLY_MS = 2_000;
const FALLBACK_LATE_MS = 10_000;
// Exceeds worst-case single-record sweep (multiple process queries plus per-PID kills).
const LOCK_STALE_MS = 5 * 60_000;
// A killed process stays in the process list until the system has finished ending it.
const KILL_SETTLE_MS = 2_000;
const KILL_POLL_INTERVAL_MS = 50;

const SAFE_RUN_ID_RE = /^[A-Za-z0-9._-]+$/;
const SENSITIVE_FILE_RE = /^(?:auth\.json|\.?credentials?(?:\.[^.]+)?)$/i;
const SAFE_ORCHESTRATOR_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VALID_STATUSES = new Set([
  "running",
  "completed",
  "failed",
  "timeout",
  "aborted",
  "orphan_ended",
  "exited",
]);
const VALID_TIMEOUT_REASONS = new Set(["stall", "limit"]);

const NULLABLE_STRING_FIELDS = [
  "sessionId",
  "workerId",
  "tier",
  "model",
  "titleEn",
  "titleAr",
  "cwd",
  "branch",
  "outDir",
  "workerName",
];
const NULLABLE_NUMBER_FIELDS = [
  "relayPid",
  "relayStartId",
  "relayCreatedAt",
  "workerPid",
  "workerStartId",
  "workerCreatedAt",
  "spawnedAt",
  "stallMinutes",
  "hardTimeoutMs",
  "finishedAt",
  "exitCode",
  "relayMissingSince",
];
const REQUIRED_NUMBER_FIELDS = ["startedAt", "lastActivityAt"];
const BOOLEAN_FIELDS = ["readOnly", "terminateRefused"];

const finishedRecordCache = new Map();
const lastMissingCheckAt = new Map();

function isFiniteNumber(candidate) {
  return typeof candidate === "number" && Number.isFinite(candidate);
}

function isSafeRunId(candidate) {
  return (
    typeof candidate === "string" &&
    candidate.length > 0 &&
    candidate !== "." &&
    candidate !== ".." &&
    !candidate.includes("..") &&
    !candidate.endsWith(".") &&
    SAFE_RUN_ID_RE.test(candidate)
  );
}

function pickRecordPatch(patch) {
  if (!patch || typeof patch !== "object") return {};
  const cleaned = {};
  for (const key of NULLABLE_STRING_FIELDS) {
    if (key in patch) cleaned[key] = typeof patch[key] === "string" ? patch[key] : null;
  }
  for (const key of NULLABLE_NUMBER_FIELDS) {
    if (key in patch) cleaned[key] = isFiniteNumber(patch[key]) ? patch[key] : null;
  }
  for (const key of REQUIRED_NUMBER_FIELDS) {
    if (key in patch && isFiniteNumber(patch[key])) cleaned[key] = patch[key];
  }
  for (const key of BOOLEAN_FIELDS) {
    if (key in patch) cleaned[key] = Boolean(patch[key]);
  }
  if ("orchestrator" in patch && typeof patch.orchestrator === "string" && SAFE_ORCHESTRATOR_RE.test(patch.orchestrator)) {
    cleaned.orchestrator = patch.orchestrator;
  }
  if ("hostId" in patch && typeof patch.hostId === "string" && patch.hostId.trim().length > 0) {
    cleaned.hostId = patch.hostId.trim();
  }
  if ("status" in patch && VALID_STATUSES.has(patch.status)) {
    cleaned.status = patch.status;
  }
  if ("timeoutReason" in patch) {
    cleaned.timeoutReason = VALID_TIMEOUT_REASONS.has(patch.timeoutReason) ? patch.timeoutReason : null;
  }
  return cleaned;
}

function buildInitialRecord(runId, fields) {
  const startedAt = isFiniteNumber(fields?.startedAt) ? fields.startedAt : Date.now();
  return {
    schema: RUN_SCHEMA,
    runId,
    hostId: currentHostId(),
    orchestrator: "generic",
    sessionId: null,
    workerId: null,
    tier: null,
    model: null,
    titleEn: null,
    titleAr: null,
    cwd: null,
    branch: null,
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
    startedAt,
    lastActivityAt: startedAt,
    stallMinutes: null,
    hardTimeoutMs: null,
    status: "running",
    finishedAt: null,
    exitCode: null,
    timeoutReason: null,
    relayMissingSince: null,
    terminateRefused: false,
    ...pickRecordPatch(fields),
  };
}

function resolveRunId(providedId, startedAt) {
  if (providedId === undefined || providedId === null) {
    return `${startedAt}-${process.pid}-${randomBytes(4).toString("hex")}`;
  }
  if (!isSafeRunId(providedId)) {
    throw new RangeError(`Invalid runId: ${String(providedId)}`);
  }
  return providedId;
}

export function createRun(fields = {}, env = process.env) {
  const startedAt = isFiniteNumber(fields?.startedAt) ? fields.startedAt : Date.now();
  const runId = resolveRunId(fields?.runId, startedAt);
  const runsDir = ensurePrivateDir(harnessPaths(env).runs, { env });
  const recordPath = path.join(runsDir, `${runId}.json`);
  const record = buildInitialRecord(runId, { ...fields, startedAt });
  writeJsonAtomic(recordPath, record, { env });
  finishedRecordCache.delete(recordPath);

  return {
    runId,
    update(patch) {
      Object.assign(record, pickRecordPatch(patch));
      writeJsonAtomic(recordPath, record, { env });
      finishedRecordCache.delete(recordPath);
    },
    finish(patch = {}) {
      Object.assign(record, pickRecordPatch(patch));
      if (record.status === "running") record.status = "completed";
      if (record.finishedAt === null) record.finishedAt = Date.now();
      record.relayMissingSince = null;
      writeJsonAtomic(recordPath, record, { env });
      finishedRecordCache.delete(recordPath);
    },
  };
}

function readRunRecord(filePath) {
  const parsed = readJson(filePath);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.schema !== RUN_SCHEMA) return null;
  if (!isSafeRunId(parsed.runId)) return null;
  if (path.basename(filePath, ".json") !== parsed.runId) return null;
  if (!VALID_STATUSES.has(parsed.status)) return null;
  return parsed;
}

function pruneDirCache(runsDir, seenPaths) {
  const prefix = `${runsDir}${path.sep}`;
  for (const cachedPath of finishedRecordCache.keys()) {
    if (cachedPath.startsWith(prefix) && !seenPaths.has(cachedPath)) {
      finishedRecordCache.delete(cachedPath);
    }
  }
}

function loadCachedOrReadRecord(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  const cached = finishedRecordCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return { ...cached.record };
  }
  const record = readRunRecord(filePath);
  if (!record) {
    finishedRecordCache.delete(filePath);
    return null;
  }
  if (record.status !== "running") {
    finishedRecordCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, record });
  } else {
    finishedRecordCache.delete(filePath);
  }
  return { ...record };
}

export function listRuns(env = process.env) {
  const runsDir = harnessPaths(env).runs;
  let entries;
  try {
    entries = fs.readdirSync(runsDir);
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }

  const seenPaths = new Set();
  const records = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json") || SENSITIVE_FILE_RE.test(entry)) continue;
    const filePath = path.join(runsDir, entry);
    seenPaths.add(filePath);
    const record = loadCachedOrReadRecord(filePath);
    if (record) records.push(record);
  }
  pruneDirCache(runsDir, seenPaths);
  records.sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0) || left.runId.localeCompare(right.runId));
  return records;
}

function isPidResponding(pid) {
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
  const nonce = randomBytes(8).toString("hex");
  const fd = fs.openSync(lockPath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, nonce, at: Date.now() }), "utf8");
  } finally {
    fs.closeSync(fd);
  }
  return { lockPath, nonce };
}

function isLockStale(lockPath) {
  try {
    const holder = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    const holderDead = Number.isInteger(holder?.pid) && holder.pid !== process.pid && !isPidResponding(holder.pid);
    if (holderDead) return true;
    return isFiniteNumber(holder?.at) && Date.now() - holder.at > LOCK_STALE_MS;
  } catch {
    try {
      return Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS;
    } catch {
      return false;
    }
  }
}

function releaseRecordLock(lock) {
  if (!lock) return;
  try {
    const current = JSON.parse(fs.readFileSync(lock.lockPath, "utf8"));
    if (current?.nonce !== lock.nonce) return;
    fs.unlinkSync(lock.lockPath);
  } catch {
    // Lock file was already removed or replaced by another sweeper.
  }
}

function tryTakeoverStaleLock(lockPath, env) {
  const takeoverPath = `${lockPath}.takeover`;
  let takeoverLock;
  try {
    takeoverLock = writeLockFile(takeoverPath, env);
  } catch (err) {
    if (err?.code === "EEXIST" && isLockStale(takeoverPath)) {
      try {
        fs.unlinkSync(takeoverPath);
      } catch {
        // Another sweeper removed the stale sentinel first.
      }
    }
    return null;
  }

  try {
    if (!isLockStale(lockPath)) return null;
    fs.unlinkSync(lockPath);
    return writeLockFile(lockPath, env);
  } catch {
    return null;
  } finally {
    releaseRecordLock(takeoverLock);
  }
}

function acquireRecordLock(recordPath, env) {
  const lockPath = `${recordPath}.lock`;
  try {
    return writeLockFile(lockPath, env);
  } catch (err) {
    if (err?.code !== "EEXIST" || !isLockStale(lockPath)) return null;
    return tryTakeoverStaleLock(lockPath, env);
  }
}

// Creation times are derived and may drift by a second, so they can show that a process is alive but never justify a kill.
function isNearCreationTime(proc, recordedAt) {
  return Math.abs(proc.createdAt - recordedAt) <= FALLBACK_EARLY_MS;
}

function classifyRelayState(record, procMap) {
  if (!Number.isInteger(record.relayPid) || record.relayPid <= 0) return "unknown";
  const relayProc = procMap.get(record.relayPid);
  if (!relayProc) return "absent";

  if (isFiniteNumber(record.relayStartId)) {
    return sameProcess(relayProc, { pid: record.relayPid, startId: record.relayStartId }) ? "alive" : "absent";
  }
  if (isFiniteNumber(record.relayCreatedAt) && isFiniteNumber(relayProc.createdAt)) {
    return isNearCreationTime(relayProc, record.relayCreatedAt) ? "alive" : "absent";
  }
  if (isFiniteNumber(relayProc.createdAt) && isFiniteNumber(record.startedAt)) {
    return relayProc.createdAt > record.startedAt + FALLBACK_EARLY_MS ? "absent" : "alive";
  }
  return "unknown";
}

function classifyWorkerState(record, procMap) {
  if (!Number.isInteger(record.workerPid) || record.workerPid <= 0) {
    return { state: "absent", proc: null, identity: null };
  }
  const workerProc = procMap.get(record.workerPid);
  if (!workerProc) {
    return { state: "absent", proc: null, identity: null };
  }

  if (isFiniteNumber(record.workerStartId)) {
    const identity = { pid: record.workerPid, startId: record.workerStartId };
    if (sameProcess(workerProc, identity)) {
      return { state: "matched", proc: workerProc, identity };
    }
    return { state: "absent", proc: null, identity: null };
  }

  if (isFiniteNumber(record.workerCreatedAt) && isFiniteNumber(workerProc.createdAt)) {
    return isNearCreationTime(workerProc, record.workerCreatedAt)
      ? { state: "unproven", proc: workerProc, identity: null }
      : { state: "absent", proc: null, identity: null };
  }

  const anchor = isFiniteNumber(record.spawnedAt) ? record.spawnedAt : record.startedAt;
  if (isFiniteNumber(workerProc.createdAt) && isFiniteNumber(anchor)) {
    if (workerProc.createdAt < anchor - FALLBACK_EARLY_MS || workerProc.createdAt > anchor + FALLBACK_LATE_MS) {
      return { state: "absent", proc: null, identity: null };
    }
  }
  return { state: "unproven", proc: workerProc, identity: null };
}

function writeIfStillRunning(recordPath, patch, env) {
  const latest = readRunRecord(recordPath);
  if (!latest || latest.status !== "running") return false;
  writeJsonAtomic(recordPath, { ...latest, ...patch }, { env });
  finishedRecordCache.delete(recordPath);
  return true;
}

function markRecordExited(recordPath, finishedAt, env) {
  const marked = writeIfStillRunning(
    recordPath,
    { status: "exited", finishedAt, relayMissingSince: null, terminateRefused: false },
    env,
  );
  lastMissingCheckAt.delete(recordPath);
  return { ended: 0, exited: marked ? 1 : 0, refused: 0 };
}

function markTerminateRefused(recordPath, env) {
  const marked = writeIfStillRunning(recordPath, { terminateRefused: true }, env);
  return { ended: 0, exited: 0, refused: marked ? 1 : 0 };
}

function advanceMissingConfirmation(recordPath, record, timing, env) {
  const { nowMs, confirmMs, maxGapMs } = timing;
  const prevCheck = lastMissingCheckAt.get(recordPath) ?? record.relayMissingSince;
  const needsFreshStart =
    !isFiniteNumber(record.relayMissingSince) ||
    nowMs < record.relayMissingSince ||
    (isFiniteNumber(prevCheck) && nowMs - prevCheck > maxGapMs);

  if (needsFreshStart) {
    writeIfStillRunning(recordPath, { relayMissingSince: nowMs }, env);
    lastMissingCheckAt.set(recordPath, nowMs);
    return false;
  }
  lastMissingCheckAt.set(recordPath, nowMs);
  return nowMs - record.relayMissingSince >= confirmMs;
}

function dropEndedTargets(knownTargets, procMap) {
  for (const [key, target] of knownTargets) {
    if (!sameProcess(procMap.get(target.pid), target)) knownTargets.delete(key);
  }
}

function isDirectLateChild(candidate, parent, procMap) {
  if (candidate.pid === process.pid || candidate.parentPid !== parent.pid) return false;
  if (!isFiniteNumber(candidate.startId) || !isFiniteNumber(parent.startId)) return false;
  if (candidate.startId < parent.startId) return false;
  const occupant = procMap.get(parent.pid);
  if (occupant && !sameProcess(occupant, parent)) {
    if (!isFiniteNumber(occupant.startId) || candidate.startId >= occupant.startId) return false;
  }
  return true;
}

function findLateDescendants(knownTargets, procMap, runId, readEnviron) {
  const added = [];
  const seen = new Set(knownTargets.keys());

  const recordMatch = (proc) => {
    const key = `${proc.pid}:${proc.startId}`;
    if (seen.has(key)) return;
    seen.add(key);
    added.push(proc);
    for (const nested of collectDescendants(proc, procMap, { runId, readEnviron })) {
      const nestedKey = `${nested.pid}:${nested.startId}`;
      if (seen.has(nestedKey)) continue;
      seen.add(nestedKey);
      added.push(nested);
    }
  };

  for (const parent of knownTargets.values()) {
    for (const candidate of procMap.values()) {
      if (isDirectLateChild(candidate, parent, procMap)) {
        recordMatch(candidate);
      }
    }
  }
  return added;
}

async function endLateDescendants(lateDescendants, procMap, record, ctx) {
  for (const child of [...lateDescendants].reverse()) {
    await terminateTree(child, procMap, {
      runId: record.runId,
      outDir: record.outDir,
      platform: ctx.platform,
      requireProof: false,
      terminate: ctx.terminate,
      readEnviron: ctx.readEnviron,
    });
  }
}

async function verifyAndCleanupSurvivors(knownTargets, record, ctx) {
  let procMap = await ctx.queryFresh();
  const deadline = performance.now() + KILL_SETTLE_MS;

  while (procMap) {
    // Checked on every pass: once its parent is gone, a late child is reparented and can no longer be recognized.
    const lateDescendants = findLateDescendants(knownTargets, procMap, record.runId, ctx.readEnviron);
    // The PID of an ended target can be reused, so children that appear under it later are unrelated.
    dropEndedTargets(knownTargets, procMap);
    if (lateDescendants.length === 0 && knownTargets.size === 0) return "cleared";

    for (const child of lateDescendants) {
      knownTargets.set(`${child.pid}:${child.startId}`, child);
    }
    await endLateDescendants(lateDescendants, procMap, record, ctx);
    if (performance.now() >= deadline) return "refused";
    // Without a pause, children that a late child started before it ended can still be traced to it.
    if (lateDescendants.length === 0) await delay(KILL_POLL_INTERVAL_MS);
    procMap = await ctx.queryFresh();
  }
  return "unknown";
}

async function endConfirmedOrphan(recordPath, ctx) {
  const preKillMap = await ctx.queryFresh();
  if (!preKillMap) return { ended: 0, exited: 0, refused: 0 };

  const fresh = readRunRecord(recordPath);
  if (!fresh || fresh.status !== "running" || fresh.hostId !== ctx.localHostId) {
    return { ended: 0, exited: 0, refused: 0 };
  }

  const relayState = classifyRelayState(fresh, preKillMap);
  if (relayState === "alive") {
    writeIfStillRunning(recordPath, { relayMissingSince: null }, ctx.env);
    lastMissingCheckAt.delete(recordPath);
    return { ended: 0, exited: 0, refused: 0 };
  }
  if (relayState !== "absent") return { ended: 0, exited: 0, refused: 0 };

  const workerState = classifyWorkerState(fresh, preKillMap);
  if (workerState.state === "absent") {
    return markRecordExited(recordPath, ctx.currentNow(), ctx.env);
  }
  if (workerState.state === "unproven") {
    return markTerminateRefused(recordPath, ctx.env);
  }

  const descendants = collectDescendants(workerState.identity, preKillMap, {
    runId: fresh.runId,
    readEnviron: ctx.readEnviron,
  });
  const knownTargets = new Map();
  for (const proc of [workerState.proc, ...descendants]) {
    knownTargets.set(`${proc.pid}:${proc.startId}`, proc);
  }

  const killResult = await terminateTree(workerState.identity, preKillMap, {
    runId: fresh.runId,
    outDir: fresh.outDir,
    platform: ctx.platform,
    terminate: ctx.terminate,
    readEnviron: ctx.readEnviron,
  });
  if (
    killResult.reason === "proof_missing" ||
    killResult.reason === "run_id_mismatch" ||
    killResult.reason === "self_protected"
  ) {
    return markTerminateRefused(recordPath, ctx.env);
  }

  const verdict = await verifyAndCleanupSurvivors(knownTargets, fresh, ctx);
  if (verdict === "unknown") return { ended: 0, exited: 0, refused: 0 };
  if (verdict === "refused") return markTerminateRefused(recordPath, ctx.env);

  const marked = writeIfStillRunning(
    recordPath,
    { status: "orphan_ended", finishedAt: ctx.currentNow(), relayMissingSince: null, terminateRefused: false },
    ctx.env,
  );
  lastMissingCheckAt.delete(recordPath);
  return { ended: marked ? 1 : 0, exited: 0, refused: 0 };
}

async function sweepSingleRecord(recordPath, initialMap, ctx) {
  const fresh = readRunRecord(recordPath);
  if (!fresh || fresh.status !== "running" || fresh.hostId !== ctx.localHostId) {
    return { ended: 0, exited: 0, refused: 0 };
  }
  const workerState = classifyWorkerState(fresh, initialMap);
  if (workerState.state === "absent") {
    return markRecordExited(recordPath, ctx.currentNow(), ctx.env);
  }
  if (!ctx.retryRefused && fresh.terminateRefused) {
    return { ended: 0, exited: 0, refused: 0 };
  }

  const bypassConfirmation = ctx.retryRefused && fresh.terminateRefused;
  const timing = { nowMs: ctx.currentNow(), confirmMs: ctx.confirmMs, maxGapMs: ctx.maxGapMs };
  if (!bypassConfirmation && !advanceMissingConfirmation(recordPath, fresh, timing, ctx.env)) {
    return { ended: 0, exited: 0, refused: 0 };
  }
  return endConfirmedOrphan(recordPath, ctx);
}

export async function sweepRuns({
  env = process.env,
  query = queryProcesses,
  terminate,
  now,
  confirmMs = DEFAULT_CONFIRM_MS,
  maxGapMs = DEFAULT_MAX_GAP_MS,
  retryRefused = false,
  hostId = currentHostId(),
  platform = process.platform,
  readEnviron,
} = {}) {
  const candidates = listRuns(env).filter(
    (record) =>
      record.status === "running" &&
      record.hostId === hostId,
  );
  if (candidates.length === 0) return { ended: 0, exited: 0, refused: 0 };

  const queryFresh = query === queryProcesses ? () => queryProcesses({ fresh: true }) : query;
  // A shared query may have started before the newest record, whose live processes would then look absent.
  const procMap = await queryFresh();
  if (!(procMap instanceof Map)) return { ended: 0, exited: 0, refused: 0 };
  const currentNow = () => (typeof now === "function" ? now() : isFiniteNumber(now) ? now : Date.now());
  const runsDir = harnessPaths(env).runs;
  const ctx = {
    env,
    queryFresh,
    terminate,
    currentNow,
    confirmMs,
    maxGapMs,
    retryRefused,
    localHostId: hostId,
    platform,
    readEnviron,
  };
  const totals = { ended: 0, exited: 0, refused: 0 };

  for (const record of candidates) {
    const recordPath = path.join(runsDir, `${record.runId}.json`);
    const relayState = classifyRelayState(record, procMap);
    if (relayState === "alive") {
      if (record.relayMissingSince !== null) {
        const lock = acquireRecordLock(recordPath, env);
        if (lock) {
          try {
            writeIfStillRunning(recordPath, { relayMissingSince: null }, env);
          } finally {
            releaseRecordLock(lock);
          }
        }
      }
      lastMissingCheckAt.delete(recordPath);
      continue;
    }
    if (relayState !== "absent") continue;

    const lock = acquireRecordLock(recordPath, env);
    if (!lock) continue;
    try {
      const outcome = await sweepSingleRecord(recordPath, procMap, ctx);
      totals.ended += outcome.ended;
      totals.exited += outcome.exited;
      totals.refused += outcome.refused;
    } finally {
      releaseRecordLock(lock);
    }
  }

  return totals;
}

function removeArtifactDirIfReal(runsDir, runId) {
  const artifactDir = path.resolve(runsDir, runId);
  if (path.dirname(artifactDir) !== path.resolve(runsDir)) return false;
  let stat;
  try {
    stat = fs.lstatSync(artifactDir);
  } catch {
    return false;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  fs.rmSync(artifactDir, { recursive: true, force: true });
  return true;
}

function pruneOrphanDirs(runsDir, entries, context) {
  const { activeOrKeptIds, prunedIdSet, now, maxAgeMs } = context;
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !isSafeRunId(entry.name)) continue;
    if (activeOrKeptIds.has(entry.name) || prunedIdSet.has(entry.name)) continue;
    const dirPath = path.join(runsDir, entry.name);
    let stat;
    try {
      stat = fs.lstatSync(dirPath);
    } catch {
      continue;
    }
    if (stat.isDirectory() && !stat.isSymbolicLink() && now - stat.mtimeMs >= maxAgeMs) {
      fs.rmSync(dirPath, { recursive: true, force: true });
      count += 1;
    }
  }
  return count;
}

// No sweeper may touch a foreign host's record, so one left behind by a reboot or a removed container only ends here.
function isAbandonedForeignRun(record, now, maxAgeMs) {
  const lastSeenAt = record.lastActivityAt ?? record.startedAt;
  return record.hostId !== currentHostId() && isFiniteNumber(lastSeenAt) && now - lastSeenAt >= maxAgeMs;
}

export function pruneRuns({
  env = process.env,
  now = Date.now(),
  maxAgeMs = DEFAULT_PRUNE_AGE_MS,
} = {}) {
  if (!isFiniteNumber(now) || !isFiniteNumber(maxAgeMs) || maxAgeMs < 0) {
    throw new RangeError("pruneRuns requires finite now and non-negative maxAgeMs");
  }
  const runsDir = harnessPaths(env).runs;
  assertWritablePath(runsDir, env);

  let entries;
  try {
    entries = fs.readdirSync(runsDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return { prunedRecords: 0, prunedDirs: 0, prunedIds: [] };
    throw err;
  }

  let prunedRecords = 0;
  let prunedDirs = 0;
  const prunedIds = [];
  const prunedIdSet = new Set();
  const activeOrKeptIds = new Set();

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json") || SENSITIVE_FILE_RE.test(entry.name)) continue;
    const filePath = path.join(runsDir, entry.name);
    const record = readRunRecord(filePath);
    if (!record) continue;
    const isRunning = record.status === "running";
    const endTime = isFiniteNumber(record.finishedAt) ? record.finishedAt : record.startedAt;
    const isExpired = isRunning
      ? isAbandonedForeignRun(record, now, maxAgeMs)
      : isFiniteNumber(endTime) && now - endTime >= maxAgeMs;
    if (!isExpired) {
      activeOrKeptIds.add(record.runId);
      continue;
    }

    fs.unlinkSync(filePath);
    finishedRecordCache.delete(filePath);
    lastMissingCheckAt.delete(filePath);
    try {
      fs.unlinkSync(`${filePath}.lock`);
    } catch {
      // Lock file absent.
    }
    prunedRecords += 1;
    prunedIds.push(record.runId);
    prunedIdSet.add(record.runId);
    if (removeArtifactDirIfReal(runsDir, record.runId)) {
      prunedDirs += 1;
    }
  }

  prunedDirs += pruneOrphanDirs(runsDir, entries, { activeOrKeptIds, prunedIdSet, now, maxAgeMs });
  return { prunedRecords, prunedDirs, prunedIds };
}
