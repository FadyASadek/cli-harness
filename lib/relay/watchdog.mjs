import { createLogActivityReader, createWorkspaceMonitor } from "./activity.mjs";

const STALL_MAX_TICK_MS = 10_000;
const STALL_MIN_TICK_MS = 50;
const STALL_MIN_SLEEP_GAP_MS = 15_000;
const WATCH_REOPEN_MAX_DELAY_MS = 2_000;
const RECORD_ACTIVITY_THROTTLE_MS = 15_000;

export function computeStallTimings(stallMin) {
  const stallMs = stallMin > 0 ? Math.max(1, Math.round(stallMin * 60_000)) : 0;
  const tickMs =
    stallMs > 0
      ? Math.max(STALL_MIN_TICK_MS, Math.min(STALL_MAX_TICK_MS, Math.floor(stallMs / 4)))
      : STALL_MAX_TICK_MS;
  const sleepGapMs = Math.max(tickMs * 3, STALL_MIN_SLEEP_GAP_MS);
  const reopenDelayMs =
    stallMs > 0
      ? Math.min(WATCH_REOPEN_MAX_DELAY_MS, Math.max(200, Math.floor(stallMs / 2)))
      : WATCH_REOPEN_MAX_DELAY_MS;
  return { stallMs, tickMs, sleepGapMs, reopenDelayMs };
}

export function createActivityThrottler({
  runHandle,
  initialAt,
  throttleMs = RECORD_ACTIVITY_THROTTLE_MS,
}) {
  let lastWriteAt = initialAt;
  return (nowMs) => {
    if (!runHandle || nowMs - lastWriteAt < throttleMs) return false;
    lastWriteAt = nowMs;
    try {
      runHandle.update({ lastActivityAt: nowMs });
    } catch {
      // Best-effort run record activity update; never fail the run.
    }
    return true;
  };
}

export function createStallWatchdog({
  workdir,
  outDir,
  logPath,
  ignoreLogPatterns = [],
  stallMin = 0,
  onStall,
  onActivity = null,
  onLogChunk = null,
  clock = Date.now,
  platform = process.platform,
  watchDir,
  statFile,
  readRange,
  maxReadBytes,
  pathExists,
  captureGit,
  captureWalk,
  autoStart = true,
}) {
  const { stallMs, tickMs, sleepGapMs, reopenDelayMs } = computeStallTimings(stallMin);
  const logReader = createLogActivityReader({
    logPath,
    ignoreLogPatterns,
    onChunk: onLogChunk,
    statFile,
    readRange,
    maxReadBytes,
    platform,
  });

  let stopped = false;
  let lastTickAt = clock();
  let awakeIdleMs = 0;
  let hadActivitySinceTick = false;
  let confirmingStall = false;

  const noteActivity = (nowMs = clock()) => {
    if (stopped) return;
    hadActivitySinceTick = true;
    awakeIdleMs = 0;
    if (onActivity) onActivity(nowMs);
  };

  const workspaceMonitor = createWorkspaceMonitor({
    workdir,
    outDir,
    stallMs,
    reopenDelayMs,
    onActivity: () => noteActivity(),
    onUnhealthy: () => {
      awakeIdleMs = 0;
    },
    platform,
    watchDir,
    pathExists,
    captureGit,
    captureWalk,
    autoStart,
  });

  const stop = () => {
    stopped = true;
    if (tickTimer) clearInterval(tickTimer);
    workspaceMonitor.stop();
  };

  const endStalledRun = () => {
    stop();
    if (onStall) onStall();
  };

  const reportStall = async () => {
    if (!workspaceMonitor.pollNow) {
      endStalledRun();
      return;
    }
    if (confirmingStall) return;
    confirmingStall = true;
    // Polling sees changes late, so look once more before a working process is ended.
    await workspaceMonitor.pollNow();
    confirmingStall = false;
    if (!stopped && workspaceMonitor.isHealthy() && awakeIdleMs >= stallMs) endStalledRun();
  };

  const tick = () => {
    if (stopped) return;
    const now = clock();
    const elapsed = now - lastTickAt;
    lastTickAt = now;

    if (logReader.poll()) {
      noteActivity(now);
    }

    // A late or backwards tick indicates system sleep or clock adjustment; reset awake idle time.
    if (elapsed < 0 || elapsed > sleepGapMs) {
      awakeIdleMs = 0;
      hadActivitySinceTick = false;
      return;
    }

    if (hadActivitySinceTick) {
      hadActivitySinceTick = false;
      awakeIdleMs = 0;
      return;
    }

    // Silence cannot be proven while workspace watching is unhealthy, or when stall is disabled.
    if (!workspaceMonitor.isHealthy() || stallMs <= 0) {
      awakeIdleMs = 0;
      return;
    }

    awakeIdleMs += elapsed;
    if (awakeIdleMs >= stallMs) reportStall();
  };

  const tickTimer = autoStart ? setInterval(tick, tickMs) : null;
  if (tickTimer) tickTimer.unref();

  return {
    noteActivity,
    tick,
    stop,
    getParsedLogOffset: logReader.getParsedOffset,
    workspaceMonitor,
  };
}
