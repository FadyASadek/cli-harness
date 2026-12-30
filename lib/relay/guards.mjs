import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { loadConfig, resolveTier } from "../config.mjs";
import { detectSession, isNestedWorker, loadOrchestrators } from "../orchestrators.mjs";
import { assertWritablePath, harnessHome } from "../paths.mjs";
import { buildInvocation, loadDriver } from "../worker-driver.mjs";
import { RelayUnavailableError, RelayUsageError } from "./args.mjs";

const DEFAULT_TIER = "standard";
const UNAVAILABLE_CODES = new Set([
  "ENOENT",
  "ERR_UNPARSABLE_SHIM",
  "ERR_DISALLOWED_SHELL",
  "ERR_INVALID_COMMAND",
]);

export function isTruthyEnv(value) {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false";
}

function probeDirWritable(dirPath, env) {
  const probePath = path.join(
    dirPath,
    `.cli-harness-probe-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  assertWritablePath(probePath, env);
  let fd;
  try {
    fd = fs.openSync(probePath, "wx", 0o600);
    return true;
  } catch (err) {
    if (err?.code === "ERR_TEST_GUARD_REAL_HOME") throw err;
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Descriptor already closed.
      }
      try {
        fs.unlinkSync(probePath);
      } catch {
        // Best-effort cleanup of probe file.
      }
    }
  }
}

export function isHarnessHomeWritable(env = process.env) {
  const home = harnessHome(env);
  assertWritablePath(home, env);

  try {
    const stat = fs.statSync(home);
    if (!stat.isDirectory()) return false;
    return probeDirWritable(home, env);
  } catch (err) {
    if (err?.code !== "ENOENT") return false;
  }

  const parent = path.dirname(home);
  if (parent === home) return false;
  try {
    const parentStat = fs.statSync(parent);
    if (!parentStat.isDirectory()) return false;
    return probeDirWritable(parent, env);
  } catch {
    return false;
  }
}

export function enforcePreRunGuards(opts, env = process.env, orchestrators = loadOrchestrators()) {
  if (isTruthyEnv(env.CODEX_SANDBOX_NETWORK_DISABLED) && !isHarnessHomeWritable(env)) {
    throw new RelayUsageError(
      "Codex sandbox network restriction detected and harness home is not writable; run the relay outside the sandbox.",
    );
  }

  if (!opts.allowNested && isNestedWorker(env, orchestrators)) {
    throw new RelayUsageError(
      "refusing to dispatch from inside a nested worker session; pass --allow-nested to override.",
    );
  }
}

export function loadValidatedConfig(env = process.env) {
  try {
    return loadConfig(env);
  } catch (err) {
    throw new RelayUsageError(err.message);
  }
}

function buildOverrideNotice({ workerId, tierName, tierWorkerId, model }) {
  const previous = tierWorkerId ? ` ("${tierWorkerId}")` : "";
  if (model !== null) {
    return `relay: --worker "${workerId}" overrides tier "${tierName}" worker${previous}; ignoring tier model and args and using --model "${model}"`;
  }
  return `relay: --worker "${workerId}" overrides tier "${tierName}" worker${previous}; ignoring tier model and args`;
}

function resolveTierSafe(config, tierName) {
  try {
    return resolveTier(config, tierName);
  } catch (err) {
    throw new RelayUsageError(err.message);
  }
}

function loadDriverSafe(workerId, env) {
  try {
    return loadDriver(workerId, env);
  } catch (err) {
    throw new RelayUsageError(err.message);
  }
}

export function resolveDispatchTarget(opts, config, env = process.env) {
  const tierName = opts.tier ?? DEFAULT_TIER;
  const tierResolved = resolveTierSafe(config, tierName);
  const notices = [];

  let workerId = tierResolved.workerId;
  let model = opts.model ?? tierResolved.model;
  let effort = tierResolved.effort;
  let tierArgs = tierResolved.args;

  if (opts.worker !== null) {
    const overridesDifferentWorker = opts.worker !== tierResolved.workerId;
    const hasTierSettingsToDrop =
      tierResolved.workerId !== null ||
      tierResolved.model !== null ||
      tierResolved.effort !== null ||
      tierResolved.args.length > 0;

    workerId = opts.worker;
    if (overridesDifferentWorker && hasTierSettingsToDrop) {
      model = opts.model ?? null;
      effort = null;
      tierArgs = [];
      notices.push(
        buildOverrideNotice({
          workerId,
          tierName,
          tierWorkerId: tierResolved.workerId,
          model,
        }),
      );
    }
  }

  if (!workerId) {
    throw new RelayUsageError(
      'No worker configured. Set "worker" in config.json (or inside the selected tier) or pass --worker <id>.',
    );
  }

  const driver = loadDriverSafe(workerId, env);
  const stallMinutes = opts.stallMin !== null ? opts.stallMin : config.watchdog.stallMinutes;

  return {
    tierName,
    workerId: driver.id,
    driver,
    model,
    effort,
    tierArgs,
    stallMinutes,
    notices,
  };
}

export function buildCheckedInvocation(driver, invocationOptions) {
  try {
    return buildInvocation(driver, invocationOptions);
  } catch (err) {
    if (UNAVAILABLE_CODES.has(err?.code)) {
      throw new RelayUnavailableError(err.message);
    }
    throw new RelayUsageError(err.message);
  }
}

export function detectOrchestratorContext(env = process.env, orchestrators = loadOrchestrators()) {
  const detected = detectSession(env, orchestrators);
  return {
    orchestrator: detected?.orchestrator ?? "generic",
    sessionId: detected?.sessionId ?? null,
  };
}
