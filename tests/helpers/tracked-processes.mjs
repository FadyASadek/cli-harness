import { queryProcesses } from "../../lib/process-table.mjs";

const POSIX_CLOCK_TOLERANCE_MS = 2_000;

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function killPidBestEffort(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch (err) {
    if (err?.code !== "ESRCH" && err?.code !== "EPERM") throw err;
  }
}

export function createTrackedProcesses({
  query = queryProcesses,
  now = Date.now,
  platform = process.platform,
} = {}) {
  const entries = new Map();
  // POSIX process start times are derived at one-second granularity, so allow bounded skew.
  const toleranceMs = platform === "win32" ? 0 : POSIX_CLOCK_TOLERANCE_MS;

  function track(pid) {
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
    entries.set(pid, now());
  }

  async function killAll() {
    const snapshot = [...entries];
    entries.clear();

    const alive = snapshot.filter(([pid]) => isPidAlive(pid));
    if (alive.length === 0) return;

    const procMap = await query({ fresh: true });
    if (!(procMap instanceof Map)) return;

    for (const [pid, trackedAt] of alive) {
      if (!Number.isFinite(trackedAt)) continue;
      const proc = procMap.get(pid);
      if (typeof proc?.createdAt !== "number" || !Number.isFinite(proc.createdAt)) continue;
      if (proc.createdAt <= trackedAt + toleranceMs) {
        killPidBestEffort(pid);
      }
    }
  }

  return { track, killAll };
}
