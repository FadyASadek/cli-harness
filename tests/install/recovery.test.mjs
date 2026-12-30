import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runCli } from "../../install.mjs";
import { writeJsonAtomic } from "../../lib/json-store.mjs";
import { harnessPaths } from "../../lib/paths.mjs";
import { applyInstallPlan } from "../../lib/install/apply.mjs";
import { checkInstall, formatCheckReport } from "../../lib/install/check.mjs";
import { canonicalPathKey } from "../../lib/install/fs-ops.mjs";
import { loadManifest } from "../../lib/install/manifest.mjs";
import { planInstall } from "../../lib/install/plan.mjs";
import { findInterruptedRuns, undoInterruptedRuns } from "../../lib/install/recovery.mjs";
import { loadCatalog } from "../../lib/install/sources.mjs";
import {
  assertSnapshotsEqual,
  createFixtureSourceTree,
  createTempWorkspace,
  snapshotDir,
} from "./helpers.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const INSTALL_MJS_URL = pathToFileURL(path.join(REPO_ROOT, "install.mjs")).href;

const workspaces = [];
const liveChildren = [];

function makeWorkspace() {
  const ws = createTempWorkspace("cli-harness-recovery-");
  workspaces.push(ws);
  return ws;
}

function createMockIo(inputLines = [], isTTY = true) {
  const stdin = new PassThrough();
  const stdoutChunks = [];
  const stderrChunks = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on("data", (chunk) => stdoutChunks.push(chunk));
  stderr.on("data", (chunk) => stderrChunks.push(chunk));

  if (inputLines.length > 0) {
    stdin.write(`${inputLines.join("\n")}\n`);
  }
  stdin.end();

  return {
    stdin,
    stdout,
    stderr,
    isTTY,
    getStdout: () => Buffer.concat(stdoutChunks).toString("utf8"),
    getStderr: () => Buffer.concat(stderrChunks).toString("utf8"),
  };
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill();
  await exited;
}

afterEach(async () => {
  while (liveChildren.length > 0) {
    await stopChild(liveChildren.pop());
  }
  while (workspaces.length > 0) {
    workspaces.pop().cleanup();
  }
});

function spawnKilledCli({ argv, env, sourceRoot, killPhase, killAtOccurrence = 1 }) {
  const script = `
import { runCli } from ${JSON.stringify(INSTALL_MJS_URL)};
const cfg = JSON.parse(process.env.TEST_KILL_CONFIG);
let seen = 0;
await runCli(cfg.argv, {
  env: { CLI_HARNESS_TEST: "1", CLI_HARNESS_USER_HOME: cfg.homeDir },
  sourceRoot: cfg.sourceRoot,
  isTTY: false,
  onWriteStep(step) {
    if (step.phase === cfg.killPhase) {
      seen += 1;
      if (seen === cfg.killAtOccurrence) {
        process.kill(process.pid, "SIGKILL");
      }
    }
  },
});
`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: {
      ...process.env,
      ...env,
      TEST_KILL_CONFIG: JSON.stringify({
        argv,
        homeDir: env.CLI_HARNESS_USER_HOME,
        sourceRoot,
        killPhase,
        killAtOccurrence,
      }),
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000,
  });
  assert.equal(result.error, undefined, `child failed to spawn: ${result.error?.message}`);
  // Windows TerminateProcess reports status 1 with signal null; POSIX reports signal SIGKILL.
  assert.ok(
    result.signal === "SIGKILL" || result.status !== 0,
    `expected SIGKILL at ${killPhase}#${killAtOccurrence}, got status=${result.status} signal=${result.signal}`,
  );
  assert.equal(result.stderr, "", `child wrote unexpected stderr before kill: ${result.stderr}`);
  return result;
}

function installFixture({ ws, sourceRoot, orchestrators = ["claude-code"], presetId = "anthropic" }) {
  const catalog = loadCatalog(sourceRoot, ws.env);
  const preset = catalog.presetById.get(presetId);
  const plan = planInstall({
    sourceRoot,
    env: ws.env,
    selections: { orchestrators, genericFile: null, preset, workerId: preset.worker },
    flags: {},
    catalog,
  });
  return applyInstallPlan({ plan, env: ws.env });
}

async function verifyDryRunUndoAndReinstall({
  ws,
  sourceRoot,
  beforeSnapshot,
  dryRunArgv,
  installArgv,
}) {
  const paths = harnessPaths(ws.env);
  const interrupted = findInterruptedRuns(paths);
  assert.equal(interrupted.length, 1, "killed run must leave one journal");
  const { journalPath } = interrupted[0];

  const afterKill = snapshotDir(ws.homeDir);
  assert.notDeepEqual(afterKill, beforeSnapshot, "killed run must have left partial disk state");

  const checkBeforeUndo = checkInstall({ sourceRoot, env: ws.env });

  const dryIo = createMockIo([], false);
  const dryCode = await runCli([...dryRunArgv, "--yes"], { ...dryIo, env: ws.env, sourceRoot });
  assert.equal(dryCode, 0, dryIo.getStderr());
  assert.equal(
    dryIo.getStdout().includes("An earlier run of the installer was interrupted before it finished."),
    true,
  );
  assertSnapshotsEqual(snapshotDir(ws.homeDir), afterKill, "--dry-run must not modify disk");

  const kept = undoInterruptedRuns({ paths, env: ws.env });
  assert.deepEqual(kept, []);
  assert.deepEqual(findInterruptedRuns(paths), []);
  assertSnapshotsEqual(
    snapshotDir(ws.homeDir),
    beforeSnapshot,
    "undoInterruptedRuns must restore exact pre-kill snapshot",
  );

  const installIo = createMockIo([], false);
  const installCode = await runCli(installArgv, { ...installIo, env: ws.env, sourceRoot });
  assert.equal(installCode, 0, installIo.getStderr());

  const checkIo = createMockIo([], false);
  const checkCode = await runCli(["--check", "--home", ws.homeDir], {
    ...checkIo,
    env: ws.env,
    sourceRoot,
  });
  assert.equal(checkCode, 0, checkIo.getStdout());

  assert.equal(checkBeforeUndo.ok, false);
  assert.equal(checkBeforeUndo.exitCode, 1);
  assert.equal(
    checkBeforeUndo.entries.some((entry) => entry.status === "drift" && entry.path === journalPath),
    true,
    `checkInstall must report drift for journal ${journalPath}:\n${formatCheckReport(checkBeforeUndo)}`,
  );
}

describe("lib/install/recovery.mjs interrupted runs, preservation, and PID guards", () => {
  it("recovers a fresh install killed in the middle of the create steps", async () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const before = snapshotDir(ws.homeDir);

    const installArgv = [
      "--orchestrators",
      "claude-code",
      "--preset",
      "anthropic",
      "--home",
      ws.homeDir,
      "--yes",
    ];
    spawnKilledCli({
      argv: installArgv,
      env: ws.env,
      sourceRoot,
      killPhase: "create",
      killAtOccurrence: 4,
    });

    await verifyDryRunUndoAndReinstall({
      ws,
      sourceRoot,
      beforeSnapshot: before,
      dryRunArgv: [
        "--orchestrators",
        "claude-code",
        "--preset",
        "anthropic",
        "--home",
        ws.homeDir,
        "--dry-run",
      ],
      installArgv,
    });
  });

  it("recovers an upgrade killed in the middle of the update steps", async () => {
    const ws = makeWorkspace();
    const sourceV1 = createFixtureSourceTree(ws.root, {
      version: "0.1.0",
      compact: true,
      extraFiles: { "lib/obsolete-v1.mjs": "export const obsolete = true;\n" },
    });
    const sourceV2 = createFixtureSourceTree(ws.root, {
      version: "0.2.0",
      compact: true,
      extraFiles: {
        "bin/relay.mjs": '#!/usr/bin/env node\nconsole.log("fixture relay 0.2.0");\n',
        "lib/new-v2.mjs": "export const fresh = true;\n",
      },
    });

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, "# Existing user rules\n", "utf8");
    installFixture({ ws, sourceRoot: sourceV1 });

    const beforeUpgrade = snapshotDir(ws.homeDir);
    const upgradeArgv = ["--orchestrators", "claude-code", "--home", ws.homeDir, "--yes"];

    spawnKilledCli({
      argv: upgradeArgv,
      env: ws.env,
      sourceRoot: sourceV2,
      killPhase: "update",
      killAtOccurrence: 2,
    });

    await verifyDryRunUndoAndReinstall({
      ws,
      sourceRoot: sourceV2,
      beforeSnapshot: beforeUpgrade,
      dryRunArgv: ["--orchestrators", "claude-code", "--home", ws.homeDir, "--dry-run"],
      installArgv: upgradeArgv,
    });
  });

  it("recovers an uninstall killed in the middle of the remove steps", async () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, "# Existing user rules\n", "utf8");
    installFixture({ ws, sourceRoot });

    const beforeUninstall = snapshotDir(ws.homeDir);
    spawnKilledCli({
      argv: ["--uninstall", "--force-config", "--home", ws.homeDir, "--yes"],
      env: ws.env,
      sourceRoot,
      killPhase: "remove",
      killAtOccurrence: 3,
    });

    await verifyDryRunUndoAndReinstall({
      ws,
      sourceRoot,
      beforeSnapshot: beforeUninstall,
      dryRunArgv: ["--uninstall", "--force-config", "--home", ws.homeDir, "--dry-run"],
      installArgv: ["--orchestrators", "claude-code", "--home", ws.homeDir, "--yes"],
    });
  });

  it("recovers an upgrade killed at the backup-index step after the manifest was written", async () => {
    const ws = makeWorkspace();
    const paths = harnessPaths(ws.env);
    const sourceV1 = createFixtureSourceTree(ws.root, {
      version: "0.1.0",
      compact: true,
      extraFiles: { "lib/obsolete-v1.mjs": "export const obsolete = true;\n" },
    });
    const sourceV2 = createFixtureSourceTree(ws.root, {
      version: "0.2.0",
      compact: true,
      extraFiles: {
        "bin/relay.mjs": '#!/usr/bin/env node\nconsole.log("fixture relay 0.2.0");\n',
        "lib/new-v2.mjs": "export const fresh = true;\n",
      },
    });

    installFixture({ ws, sourceRoot: sourceV1 });
    const beforeUpgrade = snapshotDir(ws.homeDir);
    const upgradeArgv = ["--orchestrators", "claude-code", "--home", ws.homeDir, "--yes"];

    spawnKilledCli({
      argv: upgradeArgv,
      env: ws.env,
      sourceRoot: sourceV2,
      killPhase: "backup-index",
      killAtOccurrence: 1,
    });

    assert.equal(
      loadManifest(paths.manifest).manifest.version,
      "0.2.0",
      "manifest must already be written before backup-index kill",
    );

    await verifyDryRunUndoAndReinstall({
      ws,
      sourceRoot: sourceV2,
      beforeSnapshot: beforeUpgrade,
      dryRunArgv: ["--orchestrators", "claude-code", "--home", ws.homeDir, "--dry-run"],
      installArgv: upgradeArgv,
    });
  });

  it("recovers a fresh install with a pre-existing file killed at backup-index by removing the new manifest", async () => {
    const ws = makeWorkspace();
    const paths = harnessPaths(ws.env);
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, "# Pre-existing instructions\n", "utf8");
    const before = snapshotDir(ws.homeDir);

    const installArgv = [
      "--orchestrators",
      "claude-code",
      "--preset",
      "anthropic",
      "--home",
      ws.homeDir,
      "--yes",
    ];
    spawnKilledCli({
      argv: installArgv,
      env: ws.env,
      sourceRoot,
      killPhase: "backup-index",
      killAtOccurrence: 1,
    });

    assert.equal(loadManifest(paths.manifest).exists, true);

    await verifyDryRunUndoAndReinstall({
      ws,
      sourceRoot,
      beforeSnapshot: before,
      dryRunArgv: [
        "--orchestrators",
        "claude-code",
        "--preset",
        "anthropic",
        "--home",
        ws.homeDir,
        "--dry-run",
      ],
      installArgv,
    });
  });

  it("keeps a file edited by the user after an interruption, preserves its backup, and returns its path", () => {
    const ws = makeWorkspace();
    const paths = harnessPaths(ws.env);
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    const originalBytes = Buffer.from("# Original before install\n", "utf8");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, originalBytes);

    spawnKilledCli({
      argv: [
        "--orchestrators",
        "claude-code",
        "--preset",
        "anthropic",
        "--home",
        ws.homeDir,
        "--yes",
      ],
      env: ws.env,
      sourceRoot,
      killPhase: "manifest",
      killAtOccurrence: 1,
    });

    fs.appendFileSync(claudeMd, "\n# Edited by user after crash\n", "utf8");
    const editedBytes = fs.readFileSync(claudeMd);

    const kept = undoInterruptedRuns({ paths, env: ws.env });
    assert.equal(kept.length, 1);
    assert.equal(canonicalPathKey(kept[0].realPath), canonicalPathKey(fs.realpathSync.native(claudeMd)));
    assert.equal(fs.existsSync(kept[0].backupDir), true);
    assert.equal(fs.existsSync(path.join(kept[0].backupDir, "journal.json")), false);

    const backupFilesDir = path.join(kept[0].backupDir, "files");
    const backupFiles = fs.readdirSync(backupFilesDir);
    assert.equal(backupFiles.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(backupFilesDir, backupFiles[0])), originalBytes);

    assert.deepEqual(fs.readFileSync(claudeMd), editedBytes);
    assert.equal(fs.existsSync(paths.config), false);
    assert.equal(fs.existsSync(paths.app), false);
  });

  it("keeps a newly created file edited by the user after an interruption and returns its path", () => {
    const ws = makeWorkspace();
    const paths = harnessPaths(ws.env);
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });

    spawnKilledCli({
      argv: [
        "--orchestrators",
        "claude-code",
        "--preset",
        "anthropic",
        "--home",
        ws.homeDir,
        "--yes",
      ],
      env: ws.env,
      sourceRoot,
      killPhase: "manifest",
      killAtOccurrence: 1,
    });

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    fs.appendFileSync(claudeMd, "\n# User note added after crash\n", "utf8");
    const editedBytes = fs.readFileSync(claudeMd);

    const kept = undoInterruptedRuns({ paths, env: ws.env });
    assert.equal(kept.length, 1);
    assert.equal(canonicalPathKey(kept[0].realPath), canonicalPathKey(fs.realpathSync.native(claudeMd)));
    assert.deepEqual(fs.readFileSync(claudeMd), editedBytes);
    assert.equal(fs.existsSync(paths.config), false);
    assert.equal(fs.existsSync(paths.app), false);
    assert.deepEqual(findInterruptedRuns(paths), []);
  });

  it("refuses a young journal of a live PID with ERR_INSTALLER_RUNNING and undoes it once startedAt is stale", async () => {
    const ws = makeWorkspace();
    const paths = harnessPaths(ws.env);
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const before = snapshotDir(ws.homeDir);

    spawnKilledCli({
      argv: [
        "--orchestrators",
        "claude-code",
        "--preset",
        "anthropic",
        "--home",
        ws.homeDir,
        "--yes",
      ],
      env: ws.env,
      sourceRoot,
      killPhase: "create",
      killAtOccurrence: 4,
    });

    const [{ journalPath, journal }] = findInterruptedRuns(paths);
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    liveChildren.push(sleeper);
    assert.ok(Number.isInteger(sleeper.pid) && sleeper.pid > 0);

    try {
      writeJsonAtomic(
        journalPath,
        { ...journal, pid: sleeper.pid, startedAt: new Date().toISOString() },
        { env: ws.env },
      );

      const beforeRefuse = snapshotDir(ws.homeDir);
      assert.throws(
        () => undoInterruptedRuns({ paths, env: ws.env }),
        (err) => err?.code === "ERR_INSTALLER_RUNNING",
      );
      assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeRefuse);

      // Keep the same PID alive while ageing startedAt past the 10-minute window.
      writeJsonAtomic(
        journalPath,
        { ...journal, pid: sleeper.pid, startedAt: new Date(Date.now() - 11 * 60 * 1000).toISOString() },
        { env: ws.env },
      );

      const kept = undoInterruptedRuns({ paths, env: ws.env });
      assert.deepEqual(kept, []);
      assertSnapshotsEqual(snapshotDir(ws.homeDir), before);
    } finally {
      await stopChild(sleeper);
    }
  });

  it("interactive runCli answering 'n' to the undo prompt leaves the home untouched", async () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });

    spawnKilledCli({
      argv: [
        "--orchestrators",
        "claude-code",
        "--preset",
        "anthropic",
        "--home",
        ws.homeDir,
        "--yes",
      ],
      env: ws.env,
      sourceRoot,
      killPhase: "create",
      killAtOccurrence: 4,
    });

    const beforeDecline = snapshotDir(ws.homeDir);
    const io = createMockIo(["n"], true);
    const code = await runCli(
      ["--orchestrators", "claude-code", "--preset", "anthropic", "--home", ws.homeDir],
      { ...io, env: ws.env, sourceRoot },
    );

    assert.equal(code, 0, io.getStderr());
    assert.equal(io.getStdout().includes("Undo its partial changes first?"), true);
    assert.equal(io.getStdout().includes("Cancelled. No changes were made."), true);
    assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeDecline);
  });
});
