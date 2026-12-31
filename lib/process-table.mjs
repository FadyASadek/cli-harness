import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PROCESS_QUERY_TIMEOUT_MS = 30_000;
const TASKKILL_TIMEOUT_MS = 10_000;
const PROCESS_QUERY_MAX_BUFFER = 32 * 1024 * 1024;
const LINUX_DEFAULT_TICKS_PER_SEC = 100;
const LINUX_DEFAULT_PAGE_SIZE = 4096;
const OUTDIR_BOUNDARY_RE = /[/"'\s]/;
const TOKEN_BOUNDARY_RE = /^[A-Za-z0-9._-]$/;
const CIM_DATE_RE = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/;
const PS_LINE_RE =
  /^\s*(\d+)\s+(\d+)(?:\s+(\d+))?\s+[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s+(\d+)\s+(.*)$/;
const MONTHS = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

let inFlightQuery = null;
let cachedHostId = null;

function isFiniteNumber(candidate) {
  return typeof candidate === "number" && Number.isFinite(candidate);
}

function parseStrictInt(raw) {
  if (typeof raw === "number") return Number.isSafeInteger(raw) ? raw : null;
  if (typeof raw !== "string" || !/^-?\d+$/.test(raw.trim())) return null;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseCimTimestamp(raw) {
  if (raw === null || raw === undefined) return null;
  if (isFiniteNumber(raw)) return Math.trunc(raw);
  if (typeof raw !== "string") return null;
  const dateMatch = CIM_DATE_RE.exec(raw.trim());
  if (dateMatch) {
    const ms = Number(dateMatch[1]);
    return Number.isSafeInteger(ms) ? ms : null;
  }
  const isoMs = Date.parse(raw.trim());
  return Number.isFinite(isoMs) ? Math.trunc(isoMs) : null;
}

// No .NET constructors so this runs cleanly under Windows PowerShell Constrained Language Mode.
export function windowsProcessQuery(filter = "") {
  const fields = "ProcessId,ParentProcessId,Name,CreationDate,WorkingSetSize,CommandLine";
  // PowerShell writes in the OEM code page, which turns bullets into control characters and curly quotes into plain
  // ones. One such command line would make the JSON of all processes unreadable, so only ASCII leaves PowerShell.
  return (
    `(Get-CimInstance Win32_Process ${filter} -Property ${fields} | Select-Object ${fields} | ` +
    "ConvertTo-Json -Compress -Depth 2) -replace '[^\\x20-\\x7E]', '?'"
  );
}

export function parseCimJson(stdout) {
  if (typeof stdout !== "string") return null;
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const rows = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? [parsed]
      : null;
  if (!rows) return null;

  const processes = new Map();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const pid = parseStrictInt(row.ProcessId ?? row.pid);
    if (pid === null || pid < 0) continue;
    const parentPid = parseStrictInt(row.ParentProcessId ?? row.parentPid);
    const createdAt = parseCimTimestamp(row.CreationDate ?? row.createdAt);
    const rawWorkingSet = row.WorkingSetSize ?? row.workingSet;
    const workingSet = isFiniteNumber(rawWorkingSet) && rawWorkingSet >= 0 ? rawWorkingSet : 0;
    const rawName = row.Name ?? row.name;
    const rawCmd = row.CommandLine ?? row.commandLine;

    processes.set(pid, {
      pid,
      parentPid,
      pgid: null,
      name: typeof rawName === "string" ? rawName : "",
      startId: createdAt,
      createdAt,
      commandLine: typeof rawCmd === "string" ? rawCmd : null,
      workingSet,
    });
  }
  return processes.size > 0 ? processes : null;
}

export function parseLinuxStat(statText, options = {}) {
  if (typeof statText !== "string") return null;
  const trimmed = statText.trim();
  const openIdx = trimmed.indexOf("(");
  const closeIdx = trimmed.lastIndexOf(")");
  if (openIdx <= 0 || closeIdx <= openIdx) return null;

  const pid = parseStrictInt(trimmed.slice(0, openIdx).trim());
  if (pid === null || pid <= 0) return null;

  const name = trimmed.slice(openIdx + 1, closeIdx);
  const rest = trimmed.slice(closeIdx + 1).trim();
  if (!rest) return null;
  const fields = rest.split(/\s+/);
  if (fields.length < 22) return null;

  const state = fields[0];
  const parentPid = parseStrictInt(fields[1]);
  const pgid = parseStrictInt(fields[2]);
  const startTicks = parseStrictInt(fields[19]);
  const rssPages = parseStrictInt(fields[21]);
  if (parentPid === null || startTicks === null || startTicks < 0) return null;

  const ticksPerSecond =
    isFiniteNumber(options.ticksPerSecond) && options.ticksPerSecond > 0
      ? options.ticksPerSecond
      : LINUX_DEFAULT_TICKS_PER_SEC;
  const pageSize =
    isFiniteNumber(options.pageSize) && options.pageSize > 0
      ? options.pageSize
      : LINUX_DEFAULT_PAGE_SIZE;
  const bootTimeMs = isFiniteNumber(options.bootTimeMs) ? options.bootTimeMs : null;
  const createdAt =
    bootTimeMs !== null ? bootTimeMs + Math.round((startTicks / ticksPerSecond) * 1000) : null;

  const entry = {
    pid,
    parentPid,
    pgid,
    name,
    state,
    startId: startTicks,
    createdAt,
    commandLine: typeof options.commandLine === "string" ? options.commandLine : null,
    workingSet: rssPages !== null && rssPages >= 0 ? rssPages * pageSize : 0,
  };
  if (options.environ !== undefined && options.environ !== null) {
    entry.environ = options.environ;
  }
  return entry;
}

export function parsePs(stdout) {
  if (typeof stdout !== "string") return null;
  const lines = stdout.replaceAll("\r\n", "\n").split("\n");
  const processes = new Map();

  for (const line of lines) {
    const match = PS_LINE_RE.exec(line);
    if (!match) continue;
    const pid = parseStrictInt(match[1]);
    const parentPid = parseStrictInt(match[2]);
    const pgid = match[3] !== undefined ? parseStrictInt(match[3]) : null;
    const month = MONTHS[match[4]];
    const day = Number(match[5]);
    const hour = Number(match[6]);
    const minute = Number(match[7]);
    const second = Number(match[8]);
    const year = Number(match[9]);
    const rssKb = Number(match[10]);
    const comm = match[11].trim();

    if (pid === null || parentPid === null || month === undefined) continue;
    if (day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) continue;

    const epochMs = Date.UTC(year, month, day, hour, minute, second);
    const name = comm ? path.posix.basename(comm) : "";

    processes.set(pid, {
      pid,
      parentPid,
      pgid,
      name,
      startId: epochMs,
      createdAt: epochMs,
      commandLine: null,
      workingSet: Number.isFinite(rssKb) && rssKb >= 0 ? rssKb * 1024 : 0,
    });
  }
  return processes.size > 0 ? processes : null;
}

function readLinuxBootTimeMs() {
  try {
    const stat = fs.readFileSync("/proc/stat", "utf8");
    const match = /^btime\s+(\d+)$/m.exec(stat);
    return match ? Number(match[1]) * 1000 : null;
  } catch {
    return null;
  }
}

function readLinuxCommandLine(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`);
    if (raw.length === 0) return null;
    const parts = raw
      .toString("utf8")
      .split("\0")
      .filter((part) => part.length > 0);
    return parts.length > 0 ? parts.join(" ") : null;
  } catch {
    return null;
  }
}

function readLinuxEnvironDefault(pid) {
  if (process.platform !== "linux") return null;
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, "utf8");
  } catch {
    return null;
  }
}

function queryLinuxProcesses() {
  const bootTimeMs = readLinuxBootTimeMs();
  let entries;
  try {
    entries = fs.readdirSync("/proc", { withFileTypes: true });
  } catch {
    return null;
  }

  const processes = new Map();
  for (const dirEntry of entries) {
    if (!dirEntry.isDirectory() || !/^\d+$/.test(dirEntry.name)) continue;
    const pid = Number(dirEntry.name);
    let statText;
    try {
      statText = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
      continue;
    }
    const parsed = parseLinuxStat(statText, {
      bootTimeMs,
      commandLine: readLinuxCommandLine(pid),
    });
    if (!parsed || parsed.state === "Z") continue;
    processes.set(parsed.pid, parsed);
  }
  return processes.has(process.pid) ? processes : null;
}

function execText(file, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: PROCESS_QUERY_TIMEOUT_MS,
        maxBuffer: PROCESS_QUERY_MAX_BUFFER,
        ...options,
      },
      (err, stdout) => {
        if (err || typeof stdout !== "string") resolve(null);
        else resolve(stdout);
      },
    );
  });
}

async function queryWindowsProcesses() {
  const stdout = await execText("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-WindowStyle",
    "Hidden",
    "-Command",
    windowsProcessQuery(),
  ]);
  if (!stdout) return null;
  const processes = parseCimJson(stdout);
  return processes && processes.has(process.pid) ? processes : null;
}

async function queryMacOsProcesses() {
  const psEnv = { ...process.env, LC_ALL: "C", TZ: "UTC" };
  const stdout = await execText("ps", ["-axo", "pid=,ppid=,pgid=,lstart=,rss=,comm="], { env: psEnv });
  if (!stdout) return null;
  const processes = parsePs(stdout);
  if (!processes || !processes.has(process.pid)) return null;

  const argsOutput = await execText("ps", ["-eww", "-o", "pid=,args="], { env: psEnv });
  if (argsOutput) {
    for (const line of argsOutput.split("\n")) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!match) continue;
      const entry = processes.get(Number(match[1]));
      if (entry && match[2].trim().length > 0) {
        entry.commandLine = match[2].trim();
      }
    }
  }
  return processes;
}

async function runFreshProcessQuery() {
  if (process.platform === "win32") return queryWindowsProcesses();
  if (process.platform === "linux") return queryLinuxProcesses();
  return queryMacOsProcesses();
}

export function queryProcesses(options = {}) {
  if (options?.fresh) return runFreshProcessQuery();
  if (!inFlightQuery) {
    inFlightQuery = runFreshProcessQuery().finally(() => {
      inFlightQuery = null;
    });
  }
  return inFlightQuery;
}

export function currentHostId() {
  if (cachedHostId !== null) return cachedHostId;
  const parts = [process.platform, os.hostname()];

  if (process.platform === "linux") {
    try {
      const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (bootId) parts.push(bootId);
    } catch {
      // Boot ID unavailable in restricted containers.
    }
    try {
      const pidNs = fs.readlinkSync("/proc/self/ns/pid").trim();
      if (pidNs) parts.push(pidNs);
    } catch {
      // PID namespace link unavailable.
    }
  } else if (process.platform === "darwin") {
    try {
      const bootUuid = execFileSync("sysctl", ["-n", "kern.bootsessionuuid"], {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (bootUuid) parts.push(bootUuid);
    } catch {
      // sysctl unavailable.
    }
  }

  cachedHostId = parts.join(":");
  return cachedHostId;
}

export function sameProcess(entry, identity) {
  if (!entry || !identity || typeof entry !== "object" || typeof identity !== "object") {
    return false;
  }
  if (!Number.isInteger(entry.pid) || entry.pid <= 0 || entry.pid !== identity.pid) {
    return false;
  }
  if (entry.startId === null || entry.startId === undefined) return false;
  if (identity.startId === null || identity.startId === undefined) return false;
  return entry.startId === identity.startId;
}

function readEnvironRunId(entry, readEnviron) {
  const raw = entry.environ !== undefined ? entry.environ : readEnviron ? readEnviron(entry.pid) : null;
  if (raw === null || raw === undefined) return null;

  let pairs;
  if (typeof raw === "string") {
    pairs = raw.split("\0");
  } else if (Array.isArray(raw)) {
    pairs = raw;
  } else if (typeof raw === "object") {
    const val = raw.CLI_HARNESS_RUN_ID;
    return typeof val === "string" && val.length > 0 ? val : null;
  } else {
    return null;
  }

  for (const pair of pairs) {
    if (typeof pair === "string" && pair.startsWith("CLI_HARNESS_RUN_ID=")) {
      const val = pair.slice("CLI_HARNESS_RUN_ID=".length);
      return val.length > 0 ? val : null;
    }
  }
  return null;
}

function processKey(proc) {
  return `${proc.pid}:${proc.startId}`;
}

function isChildCreatedAfterParent(candidate, parent) {
  if (isFiniteNumber(candidate.startId) && isFiniteNumber(parent.startId) && candidate.startId < parent.startId) {
    return false;
  }
  if (isFiniteNumber(candidate.createdAt) && isFiniteNumber(parent.createdAt) && candidate.createdAt < parent.createdAt) {
    return false;
  }
  return true;
}

export function collectDescendants(root, processes, options = {}) {
  if (!(processes instanceof Map) || !root) return [];
  const liveRoot = processes.get(root.pid);
  if (!sameProcess(liveRoot, root)) return [];

  const selfPid = Number.isInteger(options.selfPid) ? options.selfPid : process.pid;
  const runId = typeof options.runId === "string" && options.runId.length > 0 ? options.runId : null;
  const readEnviron = options.readEnviron ?? (process.platform === "linux" ? readLinuxEnvironDefault : null);

  const visited = new Set([processKey(liveRoot)]);
  const queue = [liveRoot];
  const descendants = [];

  const drainQueue = () => {
    while (queue.length > 0) {
      const parent = queue.shift();
      const occupant = processes.get(parent.pid);
      if (!sameProcess(occupant, parent)) continue;
      for (const candidate of processes.values()) {
        if (candidate.pid === selfPid || candidate.pid === liveRoot.pid) continue;
        if (candidate.parentPid !== parent.pid) continue;
        if (!isChildCreatedAfterParent(candidate, parent)) continue;
        const key = processKey(candidate);
        if (visited.has(key)) continue;
        visited.add(key);
        descendants.push(candidate);
        queue.push(candidate);
      }
    }
  };

  drainQueue();

  if (runId && (readEnviron || [...processes.values()].some((proc) => proc.environ !== undefined))) {
    for (const candidate of processes.values()) {
      if (candidate.pid === selfPid || candidate.pid === liveRoot.pid) continue;
      const key = processKey(candidate);
      if (visited.has(key)) continue;
      if (readEnvironRunId(candidate, readEnviron) === runId) {
        visited.add(key);
        descendants.push(candidate);
        queue.push(candidate);
      }
    }
    drainQueue();
  }

  return descendants;
}

function normalizePathText(text) {
  return text.replaceAll("\\", "/").toLowerCase();
}

function commandLineContainsOutDir(commandLine, outDir) {
  if (typeof commandLine !== "string" || typeof outDir !== "string") return false;
  const normalizedOut = normalizePathText(outDir).replace(/\/+$/, "");
  if (normalizedOut.length === 0) return false;
  const normalizedCmd = normalizePathText(commandLine);
  let cursor = 0;
  while (cursor <= normalizedCmd.length - normalizedOut.length) {
    const matchAt = normalizedCmd.indexOf(normalizedOut, cursor);
    if (matchAt === -1) return false;
    const afterAt = matchAt + normalizedOut.length;
    if (afterAt === normalizedCmd.length || OUTDIR_BOUNDARY_RE.test(normalizedCmd[afterAt])) {
      return true;
    }
    cursor = matchAt + 1;
  }
  return false;
}

function commandLineContainsRunId(commandLine, runId) {
  if (typeof commandLine !== "string" || typeof runId !== "string" || runId.length === 0) {
    return false;
  }
  let cursor = 0;
  while (cursor <= commandLine.length - runId.length) {
    const matchAt = commandLine.indexOf(runId, cursor);
    if (matchAt === -1) return false;
    const before = matchAt > 0 ? commandLine[matchAt - 1] : "";
    const after = matchAt + runId.length < commandLine.length ? commandLine[matchAt + runId.length] : "";
    if (!TOKEN_BOUNDARY_RE.test(before) && !TOKEN_BOUNDARY_RE.test(after)) return true;
    cursor = matchAt + 1;
  }
  return false;
}

export function hasKillProof(liveRoot, proof, readEnviron) {
  const runId = typeof proof?.runId === "string" && proof.runId.length > 0 ? proof.runId : null;
  if (runId && readEnvironRunId(liveRoot, readEnviron) === runId) return true;
  if (runId && commandLineContainsRunId(liveRoot.commandLine, runId)) return true;
  if (proof?.outDir && commandLineContainsOutDir(liveRoot.commandLine, proof.outDir)) return true;
  if (Number.isInteger(liveRoot.pgid) && liveRoot.pgid === liveRoot.pid) return true;
  return false;
}

function defaultTerminatePid(pid) {
  if (process.platform === "win32") {
    return new Promise((resolveKill, rejectKill) => {
      // Never pass /T: a stale parent PID could drag unrelated processes into the kill.
      execFile(
        "taskkill",
        ["/F", "/PID", String(pid)],
        { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS },
        (err) => {
          if (err) rejectKill(err);
          else resolveKill();
        },
      );
    });
  }
  try {
    process.kill(pid, "SIGKILL");
    return Promise.resolve();
  } catch (err) {
    if (err?.code === "ESRCH") return Promise.resolve();
    return Promise.reject(err);
  }
}

export async function terminateTree(root, processes, proof = {}) {
  if (!(processes instanceof Map) || !root) {
    return { ok: true, killed: [], refused: false, failedPids: [], reason: "not_found" };
  }
  const liveRoot = processes.get(root.pid);
  if (!sameProcess(liveRoot, root)) {
    return { ok: true, killed: [], refused: false, failedPids: [], reason: "not_found" };
  }
  if (liveRoot.pid === process.pid) {
    return { ok: false, killed: [], refused: true, failedPids: [], reason: "self_protected" };
  }

  const readEnviron = proof?.readEnviron ?? (process.platform === "linux" ? readLinuxEnvironDefault : null);
  const envRunId = readEnvironRunId(liveRoot, readEnviron);
  if (proof?.runId && envRunId !== null && envRunId !== proof.runId) {
    return { ok: false, killed: [], refused: true, failedPids: [], reason: "run_id_mismatch" };
  }

  const effectivePlatform = proof?.platform ?? process.platform;
  const needsProof =
    proof?.requireProof !== undefined ? Boolean(proof.requireProof) : effectivePlatform === "darwin";
  if (needsProof && !hasKillProof(liveRoot, proof, readEnviron)) {
    return { ok: false, killed: [], refused: true, failedPids: [], reason: "proof_missing" };
  }

  const descendants = collectDescendants(liveRoot, processes, {
    runId: proof?.runId,
    readEnviron,
  });
  const targets = [...descendants].reverse();
  targets.push(liveRoot);

  const terminatePid = typeof proof?.terminate === "function" ? proof.terminate : defaultTerminatePid;
  const killed = [];
  const failedPids = [];

  for (const proc of targets) {
    try {
      await terminatePid(proc.pid);
      killed.push(proc.pid);
    } catch {
      failedPids.push(proc.pid);
    }
  }

  return {
    ok: failedPids.length === 0,
    killed,
    refused: failedPids.length > 0,
    failedPids,
    reason: failedPids.length > 0 ? "terminate_failed" : null,
  };
}
