import { realpathSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";

const IS_WINDOWS = process.platform === "win32";

function nonEmptyEnvString(env, key) {
  const raw = env?.[key];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readEnvWithFallback(env, key) {
  if (env && Object.hasOwn(env, key)) return env[key];
  return process.env[key];
}

function isTestGuardEnabled(env) {
  const flag = readEnvWithFallback(env, "CLI_HARNESS_TEST");
  if (flag === undefined || flag === null) return false;
  const normalized = String(flag).trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false";
}

function realUserHomeDir() {
  try {
    const infoHome = userInfo().homedir;
    if (typeof infoHome === "string" && infoHome.length > 0) return infoHome;
  } catch {
    // Containers without an /etc/passwd entry for the current UID fall back to os.homedir().
  }
  return homedir();
}

function canonicalizeNearestExisting(targetPath) {
  let current = resolve(targetPath);
  const missingSegments = [];
  while (true) {
    try {
      const real = realpathSync.native(current);
      return missingSegments.length === 0 ? real : join(real, ...missingSegments.reverse());
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
      const parent = dirname(current);
      if (parent === current) return resolve(targetPath);
      missingSegments.push(basename(current));
      current = parent;
    }
  }
}

function isSameOrInside(candidatePath, baseDir) {
  const left = IS_WINDOWS ? baseDir.toLowerCase() : baseDir;
  const right = IS_WINDOWS ? candidatePath.toLowerCase() : candidatePath;
  const rel = relative(left, right);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// Node resolves symlinks in import.meta.url but not in argv, so both sides are compared as real paths.
export function isMainModule(metaUrl, scriptPath = process.argv[1]) {
  if (!scriptPath) return false;
  try {
    return realpathSync.native(scriptPath) === realpathSync.native(fileURLToPath(metaUrl));
  } catch {
    // A script path that no longer resolves cannot be this module.
    return false;
  }
}

export function userHome(env = process.env) {
  const override = nonEmptyEnvString(env, "CLI_HARNESS_USER_HOME");
  return override ? resolve(override) : resolve(homedir());
}

export function harnessHome(env = process.env) {
  const override = nonEmptyEnvString(env, "CLI_HARNESS_HOME");
  return override ? resolve(override) : join(userHome(env), ".cli-harness");
}

export function harnessPaths(env = process.env) {
  const home = harnessHome(env);
  return {
    home,
    app: join(home, "app"),
    config: join(home, "config.json"),
    workers: join(home, "workers"),
    runs: join(home, "runs"),
    sessions: join(home, "sessions"),
    status: join(home, "status"),
    backups: join(home, "backups"),
    manifest: join(home, "install-manifest.json"),
  };
}

export function expandHome(template, env = process.env) {
  if (typeof template !== "string") {
    throw new TypeError("expandHome expects a string path template");
  }
  if (template === "~") return userHome(env);
  if (template.startsWith("~/") || template.startsWith("~\\")) {
    return join(userHome(env), template.slice(2));
  }
  let expanded = template;
  if (expanded.includes("{userHome}")) {
    const resolvedUserHome = userHome(env);
    expanded = expanded.replaceAll("{userHome}", () => resolvedUserHome);
  }
  if (expanded.includes("{harnessHome}")) {
    const resolvedHarnessHome = harnessHome(env);
    expanded = expanded.replaceAll("{harnessHome}", () => resolvedHarnessHome);
  }
  return expanded === template ? template : normalize(expanded);
}

export function assertWritablePath(targetPath, env = process.env) {
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
    throw new TypeError("assertWritablePath expects a non-empty string path");
  }
  if (!isTestGuardEnabled(env)) return;

  const canonicalTarget = canonicalizeNearestExisting(targetPath);
  const testRootRaw = readEnvWithFallback(env, "CLI_HARNESS_TEST_ROOT");
  if (typeof testRootRaw === "string" && testRootRaw.trim().length > 0) {
    const canonicalTestRoot = canonicalizeNearestExisting(testRootRaw.trim());
    if (isSameOrInside(canonicalTarget, canonicalTestRoot)) return;
  }

  const canonicalTemp = canonicalizeNearestExisting(tmpdir());
  if (isSameOrInside(canonicalTarget, canonicalTemp)) return;

  const canonicalRealHome = canonicalizeNearestExisting(realUserHomeDir());
  if (isSameOrInside(canonicalTarget, canonicalRealHome)) {
    const err = new Error(
      `Refusing to write inside real user home while CLI_HARNESS_TEST is active: ${targetPath}`,
    );
    err.code = "ERR_TEST_GUARD_REAL_HOME";
    throw err;
  }
}
