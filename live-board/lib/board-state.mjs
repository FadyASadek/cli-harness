import fs from "node:fs";
import { freemem, totalmem } from "node:os";
import { basename, join, resolve, sep } from "node:path";

import { DEFAULT_CONFIG, loadConfig } from "../../lib/config.mjs";
import { expandHome, harnessPaths } from "../../lib/paths.mjs";
import {
  collectDescendants,
  currentHostId,
  queryProcesses as defaultQueryProcesses,
  sameProcess,
} from "../../lib/process-table.mjs";
import { listRuns } from "../../lib/run-records.mjs";
import {
  mergeChecklists,
  normalizePathKey,
  pruneChecklistCache,
  readChecklistFile,
} from "./checklist.mjs";
import { detectGitBranch } from "./git-branch.mjs";
import { loadBadgeMap, loadSources, resolveOrchestratorBadge } from "./sources/index.mjs";

const QUIET_THRESHOLD_MS = 10 * 60 * 1000;
const FOREIGN_SILENT_UNKNOWN_MS = 24 * 60 * 60 * 1000;
const FALLBACK_DISPLAY_MATCH_MS = 2_000;
const DEFAULT_PROCESS_TTL_MS = 15_000;
const MAX_STALE_SNAPSHOT_TTLS = 4;
const BYTES_PER_MB = 1024 * 1024;
const OUTDIR_BOUNDARY_RE = /[/"'\s]/;
const TOKEN_BOUNDARY_RE = /^[A-Za-z0-9._-]$/;

const STATUS_SORT_ORDER = { waiting: 0, active: 1, idle: 2, done: 3 };
const WORKER_LABEL_SORT_ORDER = {
  orphaned: 0,
  running: 1,
  quiet: 2,
  unknown: 3,
  timed_out: 4,
  failed: 5,
  ended: 6,
  finished: 7,
};
const ACTIVE_WORKER_LABELS = new Set(["running", "quiet", "orphaned"]);

function isFiniteNumber(candidate) {
  return typeof candidate === "number" && Number.isFinite(candidate);
}

function bytesToMb(bytes) {
  return Math.round(bytes / BYTES_PER_MB);
}

function safeRealpathKey(targetPath) {
  try {
    return normalizePathKey(fs.realpathSync.native(targetPath));
  } catch {
    return normalizePathKey(targetPath);
  }
}

function loadBoardConfigSafe(env) {
  try {
    const { config } = loadConfig(env);
    return { config, warnings: [] };
  } catch (err) {
    if (err?.code === "ERR_INVALID_CONFIG") {
      return {
        config: structuredClone(DEFAULT_CONFIG),
        warnings: [`config.json is invalid and was ignored: ${err.message}`],
      };
    }
    throw err;
  }
}

function commandLineMatchesToken(commandLine, token) {
  if (typeof commandLine !== "string" || typeof token !== "string" || token.length === 0) return false;
  let cursor = 0;
  while (cursor <= commandLine.length - token.length) {
    const idx = commandLine.indexOf(token, cursor);
    if (idx === -1) return false;
    const before = idx > 0 ? commandLine[idx - 1] : "";
    const after = idx + token.length < commandLine.length ? commandLine[idx + token.length] : "";
    if (!TOKEN_BOUNDARY_RE.test(before) && !TOKEN_BOUNDARY_RE.test(after)) return true;
    cursor = idx + 1;
  }
  return false;
}

function commandLineMatchesOutDir(commandLine, outDir) {
  if (typeof commandLine !== "string" || typeof outDir !== "string") return false;
  const normOut = outDir.replaceAll("\\", "/").toLowerCase().replace(/\/+$/, "");
  if (!normOut) return false;
  const normCmd = commandLine.replaceAll("\\", "/").toLowerCase();
  let cursor = 0;
  while (cursor <= normCmd.length - normOut.length) {
    const idx = normCmd.indexOf(normOut, cursor);
    if (idx === -1) return false;
    const afterIdx = idx + normOut.length;
    if (afterIdx === normCmd.length || OUTDIR_BOUNDARY_RE.test(normCmd[afterIdx])) return true;
    cursor = idx + 1;
  }
  return false;
}

function hasPlatformKillProof(liveProc, record, platform) {
  if (platform !== "darwin") return true;
  if (Number.isInteger(liveProc.pgid) && liveProc.pgid === liveProc.pid) return true;
  if (commandLineMatchesToken(liveProc.commandLine, record.runId)) return true;
  return commandLineMatchesOutDir(liveProc.commandLine, record.outDir);
}

function findLocalWorkerProcess(record, procMap) {
  if (!(procMap instanceof Map) || !Number.isInteger(record.workerPid) || record.workerPid <= 0) {
    return { liveProc: null, verified: false, identity: null };
  }
  const candidate = procMap.get(record.workerPid);
  if (!candidate) return { liveProc: null, verified: false, identity: null };

  if (isFiniteNumber(record.workerStartId)) {
    const identity = { pid: record.workerPid, startId: record.workerStartId };
    if (sameProcess(candidate, identity)) {
      return { liveProc: candidate, verified: true, identity };
    }
    return { liveProc: null, verified: false, identity: null };
  }

  if (isFiniteNumber(record.workerCreatedAt) && isFiniteNumber(candidate.createdAt)) {
    if (Math.abs(candidate.createdAt - record.workerCreatedAt) <= FALLBACK_DISPLAY_MATCH_MS) {
      return { liveProc: candidate, verified: false, identity: null };
    }
  }
  return { liveProc: null, verified: false, identity: null };
}

function formatEndCommand(pids, platform) {
  if (platform === "win32") {
    return `taskkill /F ${pids.map((pid) => `/PID ${pid}`).join(" ")}`;
  }
  return `kill -9 ${pids.join(" ")}`;
}

function buildOrphanEndCommand(record, procMatch, procMap, platform) {
  if (!procMatch.verified || !procMatch.liveProc || !procMatch.identity) return null;
  if (!hasPlatformKillProof(procMatch.liveProc, record, platform)) return null;
  const descendants = collectDescendants(procMatch.identity, procMap, { runId: record.runId });
  const pids = [procMatch.liveProc.pid, ...descendants.map((proc) => proc.pid)];
  return formatEndCommand(pids, platform);
}

export function computeRunLabel(record, now, localHostId = currentHostId()) {
  const isForeignHost = Boolean(record.hostId && record.hostId !== localHostId);
  if (record.status === "running") {
    const lastActivity = isFiniteNumber(record.lastActivityAt) ? record.lastActivityAt : record.startedAt;
    if (isForeignHost && (!isFiniteNumber(lastActivity) || now - lastActivity > FOREIGN_SILENT_UNKNOWN_MS)) {
      return "unknown";
    }
    if (record.terminateRefused || isFiniteNumber(record.relayMissingSince)) return "orphaned";
    if (isFiniteNumber(lastActivity) && now - lastActivity >= QUIET_THRESHOLD_MS) return "quiet";
    return "running";
  }
  if (record.status === "completed" || record.status === "exited") return "finished";
  if (record.status === "timeout") return "timed_out";
  if (record.status === "orphan_ended" || record.status === "aborted") return "ended";
  if (record.status === "failed") return "failed";
  return "unknown";
}

function computeOverLongRun(label, startedAt, now, longRunMinutes) {
  if (!ACTIVE_WORKER_LABELS.has(label) || !isFiniteNumber(startedAt)) return false;
  if (!isFiniteNumber(longRunMinutes) || longRunMinutes <= 0) return false;
  return now - startedAt > longRunMinutes * 60 * 1000;
}

function decorateRunRecord(record, context) {
  const { procMap, now, localHostId, platform, longRunMinutes, badgeMap } = context;
  const foreignHost = Boolean(record.hostId && record.hostId !== localHostId);
  const label = computeRunLabel(record, now, localHostId);
  const isRunning = record.status === "running";
  // Foreign host records are display-only: never look up their PIDs in this machine's process table.
  const procMatch =
    isRunning && !foreignHost ? findLocalWorkerProcess(record, procMap) : { liveProc: null, verified: false, identity: null };
  const workingSetMb = procMatch.liveProc ? bytesToMb(procMatch.liveProc.workingSet) : null;
  const endCommand =
    label === "orphaned" && !foreignHost ? buildOrphanEndCommand(record, procMatch, procMap, platform) : null;

  return {
    ...record,
    badge: resolveOrchestratorBadge(record.orchestrator, badgeMap),
    label,
    overLongRun: computeOverLongRun(label, record.startedAt, now, longRunMinutes),
    workingSetMb,
    endCommand,
    foreignHost,
  };
}

function readStatusFiles(config, env) {
  const candidateDirs = [
    resolve(harnessPaths(env).status),
    ...config.board.statusDirs.map((rawDir) => resolve(expandHome(rawDir, env))),
  ];
  const seenDirs = new Set();
  const scannedPrefixes = [];
  const seenFiles = new Set();
  const files = [];

  for (const dirPath of candidateDirs) {
    const dirKey = normalizePathKey(dirPath);
    if (seenDirs.has(dirKey)) continue;
    seenDirs.add(dirKey);
    scannedPrefixes.push(dirKey.endsWith(sep) ? dirKey : `${dirKey}${sep}`);

    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.toLowerCase().endsWith(".md")) continue;
      const fullPath = resolve(join(dirPath, entry.name));
      const fileKey = normalizePathKey(fullPath);
      if (seenFiles.has(fileKey)) continue;
      seenFiles.add(fileKey);

      const loaded = readChecklistFile(fullPath);
      if (loaded) files.push(loaded);
    }
  }

  pruneChecklistCache(seenFiles, scannedPrefixes);
  files.sort((left, right) => basename(left.path).localeCompare(basename(right.path)));
  return files;
}

function allocateUniqueSlug(baseSlug, usedSlugs) {
  let candidate = baseSlug;
  let suffix = 2;
  while (usedSlugs.has(candidate.toLowerCase())) {
    candidate = `${baseSlug}-${suffix}`;
    suffix += 1;
  }
  usedSlugs.add(candidate.toLowerCase());
  return candidate;
}

function buildGeneratedSessionSlug(orchestrator, sessionId) {
  const safeId = String(sessionId).replace(/[^A-Za-z0-9._-]/g, "-");
  return `${orchestrator}-${safeId.slice(0, 8)}-${safeId.slice(-6)}`;
}

function addAuthoritativeSession(entry, state, badgeMap) {
  const { byId, unkeyed, usedSlugs, now } = state;
  usedSlugs.add(entry.slug.toLowerCase());
  const session = {
    slug: entry.slug,
    orchestrator: entry.orchestrator || "generic",
    badge: resolveOrchestratorBadge(entry.orchestrator, badgeMap),
    sessionId: entry.sessionId ?? null,
    titleEn: entry.titleEn ?? null,
    titleAr: entry.titleAr ?? null,
    summaryEn: entry.summaryEn ?? null,
    summaryAr: entry.summaryAr ?? null,
    cwd: entry.cwd ?? null,
    branch: entry.branch ?? null,
    status: entry.status,
    startedAt: isFiniteNumber(entry.startedAt) ? entry.startedAt : now,
    updatedAt: isFiniteNumber(entry.updatedAt) ? entry.updatedAt : now,
    workers: [],
    checklist: { groups: [], waiting: [] },
    _hasExplicitStatus: true,
    _checklistPath: typeof entry.checklistPath === "string" ? safeRealpathKey(entry.checklistPath) : null,
    _aliases: new Set((entry.aliases ?? []).map((alias) => alias.trim().toLowerCase())),
    _checklistFiles: [],
  };

  if (session.sessionId) {
    byId.set(session.sessionId, session);
  } else {
    unkeyed.push(session);
  }
}

function mergeDiscoveredSession(entry, state, badgeMap, resolveBranch) {
  const { byId, usedSlugs, now } = state;
  const existing = entry.sessionId ? byId.get(entry.sessionId) : null;
  const entryUpdatedAt = isFiniteNumber(entry.updatedAt) ? entry.updatedAt : now;

  if (existing) {
    if (existing.orchestrator === "generic" && entry.orchestrator && entry.orchestrator !== "generic") {
      existing.orchestrator = entry.orchestrator;
      existing.badge = resolveOrchestratorBadge(entry.orchestrator, badgeMap);
    }
    for (const alias of entry.aliases ?? []) {
      existing._aliases.add(alias.trim().toLowerCase());
    }
    if (!existing.cwd && entry.cwd) existing.cwd = entry.cwd;
    if (!existing.branch && entry.branch) existing.branch = entry.branch;
    if (!existing.branch && existing.cwd) existing.branch = resolveBranch(existing.cwd);
    if (!existing.titleEn && entry.titleEn) existing.titleEn = entry.titleEn;
    if (entryUpdatedAt > existing.updatedAt) existing.updatedAt = entryUpdatedAt;
    return;
  }

  if (!entry.discoverable || !entry.sessionId) return;

  const orchestrator = entry.orchestrator || "generic";
  const slug = allocateUniqueSlug(buildGeneratedSessionSlug(orchestrator, entry.sessionId), usedSlugs);
  const branch = entry.branch ?? (entry.cwd ? resolveBranch(entry.cwd) : null);
  byId.set(entry.sessionId, {
    slug,
    orchestrator,
    badge: resolveOrchestratorBadge(orchestrator, badgeMap),
    sessionId: entry.sessionId,
    titleEn: entry.titleEn ?? (entry.cwd ? basename(entry.cwd) : entry.sessionId),
    titleAr: entry.titleAr ?? null,
    summaryEn: entry.summaryEn ?? null,
    summaryAr: entry.summaryAr ?? null,
    cwd: entry.cwd ?? null,
    branch,
    status: entry.status || "active",
    startedAt: isFiniteNumber(entry.startedAt) ? entry.startedAt : now,
    updatedAt: entryUpdatedAt,
    workers: [],
    checklist: { groups: [], waiting: [] },
    _hasExplicitStatus: false,
    _checklistPath: null,
    _aliases: new Set((entry.aliases ?? []).map((alias) => alias.trim().toLowerCase())),
    _checklistFiles: [],
  });
}

function applyLivenessScopes(sessions, livenessScopes) {
  const scopesByOrchestrator = new Map();
  for (const scope of livenessScopes) {
    if (scope?.checked && typeof scope.orchestrator === "string") {
      scopesByOrchestrator.set(scope.orchestrator, scope.liveSessionIds);
    }
  }

  for (const session of sessions) {
    if (!session._hasExplicitStatus || session.status !== "active" || !session.sessionId) continue;
    const liveIds = scopesByOrchestrator.get(session.orchestrator);
    if (liveIds && !liveIds.has(session.sessionId)) {
      session.status = "idle";
    }
  }
}

function deriveStandaloneChecklistStatus(parsed, checklist) {
  if (checklist.waiting.length > 0) return "waiting";
  if (parsed.title && /\b(?:complete|completed|cancelled|canceled)\b/i.test(parsed.title)) return "done";
  const allItems = checklist.groups.flatMap((group) => group.items);
  if (allItems.length > 0 && allItems.every((entry) => entry.state === "done")) return "done";
  return "idle";
}

function findChecklistOwners(file, sessions, normalizedBoardStatusDir) {
  const filePathKey = safeRealpathKey(file.path);
  const byPath = sessions.filter((session) => session._checklistPath === filePathKey);
  if (byPath.length > 0) return byPath;

  const dirPrefix = normalizedBoardStatusDir.endsWith(sep)
    ? normalizedBoardStatusDir
    : `${normalizedBoardStatusDir}${sep}`;
  const isInBoardStatusDir = filePathKey.startsWith(dirPrefix);
  if (isInBoardStatusDir) {
    const fileSlugLower = file.slug.toLowerCase();
    // A session with an explicit checklistPath does not also claim status/<slug>.md.
    const bySlug = sessions.filter((session) => !session._checklistPath && session.slug.toLowerCase() === fileSlugLower);
    if (bySlug.length > 0) return bySlug;
  }

  const quotedNameLower = file.parsed.sessionName ? file.parsed.sessionName.trim().toLowerCase() : null;
  if (!quotedNameLower) return [];

  const fileSlugLower = file.slug.toLowerCase();
  const aliasMatches = sessions.filter((session) => {
    if (!session._aliases.has(quotedNameLower)) return false;
    if (
      isInBoardStatusDir &&
      session.slug.toLowerCase() === fileSlugLower &&
      session._checklistPath &&
      session._checklistPath !== filePathKey
    ) {
      return false;
    }
    return true;
  });
  if (aliasMatches.length === 0) return [];

  const openMatches = aliasMatches.filter((session) => session.status !== "done");
  const pool = openMatches.length > 0 ? openMatches : aliasMatches;
  pool.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0) || left.slug.localeCompare(right.slug));
  return [pool[0]];
}

function createStandaloneChecklistEntry(file, usedSlugs, badgeMap) {
  return {
    slug: allocateUniqueSlug(file.slug, usedSlugs),
    orchestrator: "generic",
    badge: resolveOrchestratorBadge("generic", badgeMap),
    sessionId: null,
    titleEn: file.parsed.title || file.parsed.sessionName || file.slug,
    titleAr: null,
    summaryEn: null,
    summaryAr: null,
    cwd: null,
    branch: null,
    status: "idle",
    startedAt: file.birthtimeMs,
    updatedAt: file.mtimeMs,
    workers: [],
    checklist: { groups: [], waiting: [] },
    _hasExplicitStatus: false,
    _checklistFiles: [file],
  };
}

function finalizeAttachedChecklists(entries) {
  for (const session of entries) {
    if (session._checklistFiles.length === 0) continue;
    session._checklistFiles.sort((left, right) => right.mtimeMs - left.mtimeMs || left.path.localeCompare(right.path));
    session.checklist = mergeChecklists(session._checklistFiles.map((file) => file.parsed));

    const newestMtime = session._checklistFiles[0].mtimeMs;
    if (newestMtime > session.updatedAt) session.updatedAt = newestMtime;

    if (!session._hasExplicitStatus) {
      if (session.sessionId === null) {
        session.status = deriveStandaloneChecklistStatus(session._checklistFiles[0].parsed, session.checklist);
      } else if (session.checklist.waiting.length > 0) {
        session.status = "waiting";
      }
    }
  }
}

function attachChecklists(baseSessions, usedSlugs, statusFiles, context) {
  const { boardStatusDir, badgeMap } = context;
  const normalizedBoardStatusDir = safeRealpathKey(boardStatusDir);
  const standaloneEntries = [];
  const standaloneByName = new Map();

  for (const file of statusFiles) {
    const owners = findChecklistOwners(file, baseSessions, normalizedBoardStatusDir);
    if (owners.length > 0) {
      for (const owner of owners) owner._checklistFiles.push(file);
      continue;
    }

    const quotedNameLower = file.parsed.sessionName ? file.parsed.sessionName.trim().toLowerCase() : null;
    if (quotedNameLower && standaloneByName.has(quotedNameLower)) {
      standaloneByName.get(quotedNameLower)._checklistFiles.push(file);
      continue;
    }

    const entry = createStandaloneChecklistEntry(file, usedSlugs, badgeMap);
    standaloneEntries.push(entry);
    if (quotedNameLower) standaloneByName.set(quotedNameLower, entry);
  }

  const allEntries = [...baseSessions, ...standaloneEntries];
  finalizeAttachedChecklists(allEntries);
  return allEntries;
}

function sortWorkers(workers) {
  workers.sort((left, right) => {
    const rankDiff = (WORKER_LABEL_SORT_ORDER[left.label] ?? 99) - (WORKER_LABEL_SORT_ORDER[right.label] ?? 99);
    if (rankDiff !== 0) return rankDiff;
    return (right.startedAt ?? 0) - (left.startedAt ?? 0);
  });
}

function stripInternalFields(session) {
  return {
    slug: session.slug,
    orchestrator: session.orchestrator,
    badge: session.badge,
    sessionId: session.sessionId,
    titleEn: session.titleEn,
    titleAr: session.titleAr,
    summaryEn: session.summaryEn,
    summaryAr: session.summaryAr,
    cwd: session.cwd,
    branch: session.branch,
    status: session.status,
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
    workers: session.workers,
    checklist: session.checklist,
  };
}

function attachAllWorkers(sessionsById, allSessions, sourceWorkers, context) {
  const { env, now, longRunMinutes, badgeMap } = context;
  const unassignedWorkers = [];

  for (const run of listRuns(env)) {
    const worker = decorateRunRecord(run, context);
    const owner = worker.sessionId ? sessionsById.get(worker.sessionId) : null;
    if (owner) owner.workers.push(worker);
    else unassignedWorkers.push(worker);
  }

  for (const rawWorker of sourceWorkers) {
    const worker = {
      ...rawWorker,
      badge: resolveOrchestratorBadge(rawWorker.orchestrator, badgeMap),
      overLongRun: computeOverLongRun(rawWorker.label, rawWorker.startedAt, now, longRunMinutes),
    };
    const owner = worker.sessionId ? sessionsById.get(worker.sessionId) : null;
    if (owner) owner.workers.push(worker);
    else unassignedWorkers.push(worker);
  }

  for (const session of allSessions) sortWorkers(session.workers);
  sortWorkers(unassignedWorkers);
  return unassignedWorkers;
}

export function createStateCollector({
  queryProcesses = defaultQueryProcesses,
  env = process.env,
  now = () => Date.now(),
  processCacheTtlMs = DEFAULT_PROCESS_TTL_MS,
  hostId = currentHostId(),
  platform = process.platform,
  sources,
} = {}) {
  const cache = { procMap: null, lastAttemptAt: null, stale: false };
  let inFlightRefresh = null;
  const branchCache = new Map();
  const badgeMap = loadBadgeMap();

  function resolveCachedBranch(cwd, currentNow) {
    if (typeof cwd !== "string" || cwd.trim().length === 0) return null;
    const key = normalizePathKey(cwd);
    const cached = branchCache.get(key);
    if (cached && currentNow - cached.checkedAt < processCacheTtlMs) {
      return cached.branch;
    }
    const branch = detectGitBranch(cwd);
    branchCache.set(key, { branch, checkedAt: currentNow });
    return branch;
  }

  async function refreshProcessCache() {
    let queried = null;
    try {
      queried = await queryProcesses();
    } catch {
      queried = null;
    }
    if (queried instanceof Map) {
      cache.procMap = queried;
      cache.stale = false;
    } else {
      cache.stale = true;
    }
    cache.lastAttemptAt = now();
  }

  async function resolveProcessSnapshot(currentNow) {
    const snapshotAge = cache.lastAttemptAt === null ? Infinity : currentNow - cache.lastAttemptAt;
    if (snapshotAge >= processCacheTtlMs) {
      inFlightRefresh ??= refreshProcessCache().finally(() => {
        inFlightRefresh = null;
      });
      // Serve last snapshot while refreshing so a busy OS process query never stalls the page.
      const canServeSnapshot = cache.procMap && snapshotAge < processCacheTtlMs * MAX_STALE_SNAPSHOT_TTLS;
      if (!canServeSnapshot) await inFlightRefresh;
    }

    const warnings = [];
    if (cache.stale) {
      warnings.push(
        cache.procMap instanceof Map
          ? "Process query failed; showing last known process state."
          : "Process query failed; live process status is unavailable.",
      );
    }
    return { procMap: cache.procMap, warnings };
  }

  async function collectState() {
    const currentNow = now();
    const { config, warnings: configWarnings } = loadBoardConfigSafe(env);
    const { procMap, warnings: procWarnings } = await resolveProcessSnapshot(currentNow);
    const activeSources = sources ?? (await loadSources());

    const mergeState = { byId: new Map(), unkeyed: [], usedSlugs: new Set(), now: currentNow };
    const sourceWorkers = [];
    const livenessScopes = [];
    const resolveBranch = (cwd) => resolveCachedBranch(cwd, currentNow);

    for (const source of activeSources) {
      const outcome = await source.read({ env, processes: procMap, now: currentNow, platform });
      for (const session of outcome.sessions ?? []) {
        if (session.authoritative) addAuthoritativeSession(session, mergeState, badgeMap);
        else mergeDiscoveredSession(session, mergeState, badgeMap, resolveBranch);
      }
      for (const worker of outcome.workers ?? []) {
        sourceWorkers.push(worker);
      }
      if (outcome.livenessScope) livenessScopes.push(outcome.livenessScope);
    }

    const baseSessions = [...mergeState.byId.values(), ...mergeState.unkeyed];
    applyLivenessScopes(baseSessions, livenessScopes);

    const statusFiles = readStatusFiles(config, env);
    const allSessions = attachChecklists(baseSessions, mergeState.usedSlugs, statusFiles, {
      boardStatusDir: harnessPaths(env).status,
      badgeMap,
    });
    const unassignedWorkers = attachAllWorkers(mergeState.byId, allSessions, sourceWorkers, {
      env,
      procMap,
      now: currentNow,
      localHostId: hostId,
      platform,
      longRunMinutes: config.watchdog.longRunMinutes,
      badgeMap,
    });

    allSessions.sort((left, right) => {
      const rankDiff = (STATUS_SORT_ORDER[left.status] ?? 99) - (STATUS_SORT_ORDER[right.status] ?? 99);
      if (rankDiff !== 0) return rankDiff;
      return (right.startedAt ?? 0) - (left.startedAt ?? 0) || left.slug.localeCompare(right.slug);
    });

    return {
      now: currentNow,
      config: {
        language: config.board.language,
        longRunMinutes: config.watchdog.longRunMinutes,
      },
      memory: { freeMb: bytesToMb(freemem()), totalMb: bytesToMb(totalmem()) },
      sessions: allSessions.map(stripInternalFields),
      unassignedWorkers,
      warnings: [...procWarnings, ...configWarnings],
    };
  }

  return { collectState };
}
