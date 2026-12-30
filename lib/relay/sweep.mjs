import { currentHostId } from "../process-table.mjs";
import { listRuns, sweepRuns } from "../run-records.mjs";

export const SWEEP_FOLLOWUP_DELAY_MS = 5_100;

function isPidResponding(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function safeListRuns(list, env) {
  try {
    const records = list(env);
    return Array.isArray(records) ? records : [];
  } catch {
    return [];
  }
}

function listOtherLocalRuns(records, { ownRunId, hostId }) {
  return records.filter(
    (rec) =>
      rec?.status === "running" &&
      rec.hostId === hostId &&
      rec.runId !== ownRunId &&
      rec.relayPid !== process.pid,
  );
}

export function startStartupSweep({
  env = process.env,
  ownRunId = null,
  followUpDelayMs = SWEEP_FOLLOWUP_DELAY_MS,
  list = listRuns,
  sweep = sweepRuns,
  hostId = currentHostId(),
} = {}) {
  const scope = { ownRunId, hostId };
  // Any other run counts here: a dead relay's PID may belong to an unrelated process by now.
  if (listOtherLocalRuns(safeListRuns(list, env), scope).length === 0) {
    return () => {};
  }

  let cancelled = false;
  let followUpTimer = null;

  Promise.resolve()
    .then(() => sweep({ env, retryRefused: true, hostId }))
    .then((firstOutcome) => {
      if (cancelled) return;
      const retryOnFollowUp = (firstOutcome?.refused ?? 0) === 0;
      const needsConfirmation = listOtherLocalRuns(safeListRuns(list, env), scope).some(
        (rec) =>
          (retryOnFollowUp || !rec.terminateRefused) &&
          (rec.relayMissingSince !== null || !isPidResponding(rec.relayPid)),
      );
      if (!needsConfirmation) return;

      followUpTimer = setTimeout(() => {
        followUpTimer = null;
        if (cancelled) return;
        Promise.resolve()
          .then(() => sweep({ env, retryRefused: retryOnFollowUp, hostId }))
          .catch(() => {});
      }, followUpDelayMs);
      followUpTimer.unref();
    })
    .catch(() => {});

  return () => {
    cancelled = true;
    if (followUpTimer) {
      clearTimeout(followUpTimer);
      followUpTimer = null;
    }
  };
}
