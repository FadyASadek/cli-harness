import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { loadConfig } from "../../lib/config.mjs";
import { harnessPaths } from "../../lib/paths.mjs";
import { applyInstallPlan } from "../../lib/install/apply.mjs";
import { parseBlock } from "../../lib/install/block.mjs";
import { checkInstall } from "../../lib/install/check.mjs";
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

const workspaces = [];

function makeWorkspace() {
  const ws = createTempWorkspace("cli-harness-apply-");
  workspaces.push(ws);
  return ws;
}

afterEach(() => {
  while (workspaces.length > 0) {
    workspaces.pop().cleanup();
  }
});

describe("lib/install/apply.mjs transactional apply, journal, backup, and rollback", () => {
  it("installs full tree with Codex rules gated unless allowCodexRules is true, and keeps POSIX modes", () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root);
    const catalog = loadCatalog(sourceRoot, ws.env);
    const paths = harnessPaths(ws.env);

    // Pre-existing user instruction file with custom mode and content.
    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, "# Existing user rules\r\nKeep verbatim.\r\n", "utf8");
    if (process.platform !== "win32") {
      fs.chmodSync(claudeMd, 0o644);
    }

    const selections = {
      orchestrators: ["claude-code", "codex"],
      genericFile: null,
      preset: catalog.presetById.get("anthropic"),
      workerId: "claude",
    };

    const plan = planInstall({ sourceRoot, env: ws.env, selections, flags: {}, catalog });
    const outcome = applyInstallPlan({ plan, env: ws.env, allowCodexRules: false });

    assert.equal(outcome.changed, true);
    assert.ok(outcome.backupDir && fs.existsSync(outcome.backupDir), "pre-existing CLAUDE.md must be backed up");
    assert.equal(fs.existsSync(path.join(outcome.backupDir, "journal.json")), false, "journal removed on commit");
    assert.equal(outcome.notices.some((n) => n.includes("Codex sandbox rules")), true);
    assert.equal(
      fs.existsSync(path.join(ws.homeDir, ".codex", "rules", "default.rules")),
      false,
      "Codex rules must not be written without approval",
    );

    // Valid config installed and loadable by core loadConfig().
    const loadedConfig = loadConfig(ws.env);
    assert.equal(loadedConfig.source, paths.config);
    assert.deepEqual(loadedConfig.config.orchestrators, ["claude-code", "codex"]);
    assert.equal(loadedConfig.config.worker, "claude");

    // Existing CLAUDE.md preserves outside content (CRLF) and POSIX mode.
    const claudeText = fs.readFileSync(claudeMd, "utf8");
    assert.equal(claudeText.startsWith("# Existing user rules\r\nKeep verbatim.\r\n\r\n"), true);
    assert.equal(parseBlock(claudeText).intact, true);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(claudeMd).mode & 0o777, 0o644);
      assert.equal(fs.statSync(paths.runs).mode & 0o777, 0o700);
      assert.equal(fs.statSync(paths.config).mode & 0o777, 0o600);
    }

    // Manifest is valid and records codexRulesEnabled=false.
    const { manifest } = loadManifest(paths.manifest);
    assert.equal(manifest.codexRulesEnabled, false);
    assert.ok(fs.existsSync(path.join(paths.app, "bin", "relay.mjs")));
    assert.ok(fs.existsSync(path.join(paths.app, "live-board", "board-cli.mjs")));

    // Second run with allowCodexRules=true adds ONLY the Codex rules block and updates manifest.
    const secondPlan = planInstall({ sourceRoot, env: ws.env, selections, flags: {}, catalog });
    const secondOutcome = applyInstallPlan({ plan: secondPlan, env: ws.env, allowCodexRules: true });
    assert.equal(secondOutcome.changed, true);
    const rulesPath = path.join(ws.homeDir, ".codex", "rules", "default.rules");
    assert.equal(fs.existsSync(rulesPath), true);
    const parsedRules = parseBlock(fs.readFileSync(rulesPath, "utf8"), { comment: "#" });
    assert.equal(parsedRules.found, true);
    assert.equal(parsedRules.intact, true);
    assert.equal(loadManifest(paths.manifest).manifest.codexRulesEnabled, true);

    // Third run is completely idempotent: zero disk mutations.
    const beforeIdempotent = snapshotDir(ws.homeDir);
    const thirdPlan = planInstall({ sourceRoot, env: ws.env, selections, flags: {}, catalog });
    const thirdOutcome = applyInstallPlan({ plan: thirdPlan, env: ws.env, allowCodexRules: true });
    assert.equal(thirdOutcome.changed, false);
    assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeIdempotent);
  });

  it("rolls back completely on injected failure at EVERY SINGLE write step (fresh install and upgrade)", () => {
    const ws = makeWorkspace();
    const sourceV1 = createFixtureSourceTree(ws.root, {
      version: "0.1.0",
      compact: true,
      extraFiles: {
        "lib/obsolete-v1.mjs": "export const obsolete = true;\n",
        "skills/worker-delegate/references/old-ref.md": "# old ref\n",
      },
    });
    const sourceV2 = createFixtureSourceTree(ws.root, {
      version: "0.2.0",
      compact: true,
      extraFiles: {
        "bin/relay.mjs": '#!/usr/bin/env node\nconsole.log("fixture relay 0.2.0");\n',
        "lib/new-v2-module.mjs": "export const v = 2;\n",
      },
    });

    const catalogV1 = loadCatalog(sourceV1, ws.env);
    const selections = {
      orchestrators: ["claude-code", "codex"],
      genericFile: null,
      preset: catalogV1.presetById.get("openai"),
      workerId: "codex",
    };

    // Determine total write steps on a fresh install using a probe home, then fail at EVERY step 0..total-1.
    const probeWs = makeWorkspace();
    const probePlan = planInstall({ sourceRoot: sourceV1, env: probeWs.env, selections, flags: {}, catalog: catalogV1 });
    const probeOutcome = applyInstallPlan({ plan: probePlan, env: probeWs.env, allowCodexRules: true });
    const freshSteps = probeOutcome.totalWriteSteps;
    assert.ok(freshSteps >= 10, `expected >= 10 write steps, got ${freshSteps}`);

    const emptyBefore = snapshotDir(ws.homeDir);
    for (let failAt = 0; failAt < freshSteps; failAt += 1) {
      const plan = planInstall({ sourceRoot: sourceV1, env: ws.env, selections, flags: {}, catalog: catalogV1 });
      assert.throws(
        () =>
          applyInstallPlan({
            plan,
            env: ws.env,
            allowCodexRules: true,
            onWriteStep(step) {
              if (step.index === failAt) {
                const err = new Error(`injected failure at fresh step ${failAt} (${step.phase})`);
                err.code = "ERR_INJECTED";
                throw err;
              }
            },
          }),
        (err) => err?.code === "ERR_INJECTED",
      );
      assertSnapshotsEqual(
        snapshotDir(ws.homeDir),
        emptyBefore,
        `fresh install rollback failed at write step ${failAt}`,
      );
    }

    // Install v1 cleanly (with pre-existing user files), then test failure at EVERY write step during upgrade v1 -> v2.
    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, "# Keep me intact\n", "utf8");
    const v1Plan = planInstall({ sourceRoot: sourceV1, env: ws.env, selections, flags: {}, catalog: catalogV1 });
    applyInstallPlan({ plan: v1Plan, env: ws.env, allowCodexRules: true });

    const catalogV2 = loadCatalog(sourceV2, ws.env);
    const beforeUpgrade = snapshotDir(ws.homeDir);

    // Probe total write steps for the upgrade on probeWs.
    const probeUpgradePlan = planInstall({
      sourceRoot: sourceV2,
      env: probeWs.env,
      selections,
      flags: {},
      catalog: catalogV2,
    });
    const probeUpgradeOutcome = applyInstallPlan({
      plan: probeUpgradePlan,
      env: probeWs.env,
      allowCodexRules: true,
    });
    const upgradeSteps = probeUpgradeOutcome.totalWriteSteps;
    assert.ok(upgradeSteps >= 5, `expected >= 5 upgrade write steps, got ${upgradeSteps}`);

    for (let failAt = 0; failAt < upgradeSteps; failAt += 1) {
      const upgradePlan = planInstall({
        sourceRoot: sourceV2,
        env: ws.env,
        selections,
        flags: {},
        catalog: catalogV2,
      });
      assert.throws(
        () =>
          applyInstallPlan({
            plan: upgradePlan,
            env: ws.env,
            allowCodexRules: true,
            onWriteStep(step) {
              if (step.index === failAt) {
                const err = new Error(`injected failure at upgrade step ${failAt} (${step.phase})`);
                err.code = "ERR_INJECTED";
                throw err;
              }
            },
          }),
        (err) => err?.code === "ERR_INJECTED",
      );
      assertSnapshotsEqual(
        snapshotDir(ws.homeDir),
        beforeUpgrade,
        `upgrade rollback failed at write step ${failAt}`,
      );
    }
  });

  it("writes through symlinked directories (and file symlinks where permitted) and blocks real-home escape", () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const catalog = loadCatalog(sourceRoot, ws.env);

    // Directory symlink/junction: ~/.claude -> <home>/shared-claude (works without admin on Windows too).
    const realClaudeDir = path.join(ws.homeDir, "shared-claude");
    const claudeDirLink = path.join(ws.homeDir, ".claude");
    const realClaudeMd = path.join(realClaudeDir, "CLAUDE.md");
    fs.mkdirSync(realClaudeDir, { recursive: true });
    fs.writeFileSync(realClaudeMd, "# Via symlinked dir\n", "utf8");
    fs.symlinkSync(realClaudeDir, claudeDirLink, process.platform === "win32" ? "junction" : "dir");

    const selections = {
      orchestrators: ["claude-code"],
      genericFile: null,
      preset: catalog.presetById.get("anthropic"),
      workerId: "claude",
    };
    const dirPlan = planInstall({ sourceRoot, env: ws.env, selections, flags: {}, catalog });
    applyInstallPlan({ plan: dirPlan, env: ws.env });

    assert.equal(fs.lstatSync(claudeDirLink).isSymbolicLink(), true, "dir symlink must remain a symlink");
    const dirTargetText = fs.readFileSync(realClaudeMd, "utf8");
    assert.equal(dirTargetText.startsWith("# Via symlinked dir\n\n"), true);
    assert.equal(parseBlock(dirTargetText).intact, true);

    // Directory junction pointing into the real user home must be refused under CLI_HARNESS_TEST=1.
    const escapeWs = makeWorkspace();
    const escapeDirLink = path.join(escapeWs.homeDir, "escape-dir");
    fs.symlinkSync(
      os.userInfo().homedir,
      escapeDirLink,
      process.platform === "win32" ? "junction" : "dir",
    );
    const beforeEscape = snapshotDir(escapeWs.homeDir);
    const escapePlan = planInstall({
      sourceRoot,
      env: escapeWs.env,
      selections: {
        orchestrators: ["generic"],
        genericFile: path.join(escapeDirLink, ".cli-harness-never-touch.md"),
        preset: catalog.presetById.get("anthropic"),
        workerId: "claude",
      },
      flags: {},
      catalog,
    });
    assert.throws(
      () => applyInstallPlan({ plan: escapePlan, env: escapeWs.env }),
      (err) => err?.code === "ERR_TEST_GUARD_REAL_HOME",
    );
    assertSnapshotsEqual(snapshotDir(escapeWs.homeDir), beforeEscape);

    // Direct file symlink check (runs on POSIX and Windows with Developer Mode / admin).
    const fileWs = makeWorkspace();
    const realTarget = path.join(fileWs.homeDir, "shared", "real-claude.md");
    const linkPath = path.join(fileWs.homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(realTarget), { recursive: true });
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.writeFileSync(realTarget, "# Real target file\n", "utf8");

    try {
      fs.symlinkSync(realTarget, linkPath, "file");
    } catch (err) {
      if (err?.code === "EPERM" || err?.code === "EACCES") {
        return;
      }
      throw err;
    }

    const filePlan = planInstall({ sourceRoot, env: fileWs.env, selections, flags: {}, catalog });
    applyInstallPlan({ plan: filePlan, env: fileWs.env });
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, "file symlink itself must stay a symlink");
    const fileTargetText = fs.readFileSync(realTarget, "utf8");
    assert.equal(fileTargetText.startsWith("# Real target file\n\n"), true);
    assert.equal(parseBlock(fileTargetText).intact, true);
  });

  it("rolls back cleanly on read-only target files and read-only parent directories", () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root);
    const catalog = loadCatalog(sourceRoot, ws.env);

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, "# Locked file\n", "utf8");
    fs.chmodSync(claudeMd, 0o444);

    try {
      const before = snapshotDir(ws.homeDir);
      const plan = planInstall({
        sourceRoot,
        env: ws.env,
        selections: {
          orchestrators: ["claude-code"],
          genericFile: null,
          preset: catalog.presetById.get("anthropic"),
          workerId: "claude",
        },
        flags: {},
        catalog,
      });

      assert.throws(
        () => applyInstallPlan({ plan, env: ws.env }),
        (err) => err?.code === "EACCES" || err?.code === "EPERM",
      );
      assertSnapshotsEqual(snapshotDir(ws.homeDir), before, "read-only file failure must roll back completely");
    } finally {
      fs.chmodSync(claudeMd, 0o644);
    }

    if (process.platform !== "win32") {
      const roWs = makeWorkspace();
      const lockedDir = path.join(roWs.homeDir, ".claude");
      fs.mkdirSync(lockedDir, { recursive: true });
      fs.chmodSync(lockedDir, 0o500);
      try {
        const before = snapshotDir(roWs.homeDir);
        const plan = planInstall({
          sourceRoot,
          env: roWs.env,
          selections: {
            orchestrators: ["claude-code"],
            genericFile: null,
            preset: catalog.presetById.get("anthropic"),
            workerId: "claude",
          },
          flags: {},
          catalog,
        });
        assert.throws(
          () => applyInstallPlan({ plan, env: roWs.env }),
          (err) => err?.code === "EACCES" || err?.code === "EPERM",
        );
        assertSnapshotsEqual(snapshotDir(roWs.homeDir), before, "read-only directory must roll back completely");
      } finally {
        fs.chmodSync(lockedDir, 0o700);
      }
    }
  });

  it("stops the board with the installer's own board-cli before replacing app/ and aborts if stop fails", () => {
    const ws = makeWorkspace();
    const stopLog = path.join(ws.root, "board-stops.log");
    const envWithLog = { ...ws.env, FIXTURE_BOARD_STOP_LOG: stopLog };

    const sourceV1 = createFixtureSourceTree(ws.root, { version: "0.1.0" });
    const sourceV2 = createFixtureSourceTree(ws.root, {
      version: "0.2.0",
      extraFiles: { "bin/relay.mjs": '#!/usr/bin/env node\nconsole.log("v2");\n' },
    });
    const catalogV1 = loadCatalog(sourceV1, envWithLog);
    const catalogV2 = loadCatalog(sourceV2, envWithLog);
    const selections = {
      orchestrators: ["claude-code"],
      genericFile: null,
      preset: catalogV1.presetById.get("anthropic"),
      workerId: "claude",
    };

    // A fresh install has no app folder yet, so there is no board to stop.
    const planV1 = planInstall({ sourceRoot: sourceV1, env: envWithLog, selections, flags: {}, catalog: catalogV1 });
    const resV1 = applyInstallPlan({ plan: planV1, env: envWithLog });
    assert.equal(resV1.boardStopped, false);
    assert.equal(fs.existsSync(stopLog), false);

    // An upgrade stops the board before it replaces app/.
    const planV2 = planInstall({ sourceRoot: sourceV2, env: envWithLog, selections, flags: {}, catalog: catalogV2 });
    const resV2 = applyInstallPlan({ plan: planV2, env: envWithLog });
    assert.equal(resV2.boardStopped, true);
    assert.equal(fs.readFileSync(stopLog, "utf8").trim(), ws.homeDir);

    // A damaged installed copy must not matter; a board that cannot be stopped aborts before any change.
    fs.writeFileSync(path.join(harnessPaths(ws.env).app, "live-board", "board-cli.mjs"), "broken(", "utf8");
    const sourceV3 = createFixtureSourceTree(ws.root, {
      version: "0.3.0",
      boardCliScript: 'process.stderr.write("stop refused\\n"); process.exit(1);\n',
    });
    const catalogV3 = loadCatalog(sourceV3, envWithLog);
    const beforeFailedStop = snapshotDir(ws.homeDir);
    const planV3 = planInstall({ sourceRoot: sourceV3, env: envWithLog, selections, flags: {}, catalog: catalogV3 });
    assert.throws(
      () => applyInstallPlan({ plan: planV3, env: envWithLog }),
      (err) => err?.code === "ERR_BOARD_STOP_FAILED",
    );
    assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeFailedStop);
  });

  it("refuses with ERR_TARGET_CHANGED when CLAUDE.md is edited between plan and apply", () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const catalog = loadCatalog(sourceRoot, ws.env);

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, "# Before plan\n", "utf8");

    const plan = planInstall({
      sourceRoot,
      env: ws.env,
      selections: {
        orchestrators: ["claude-code"],
        genericFile: null,
        preset: catalog.presetById.get("anthropic"),
        workerId: "claude",
      },
      flags: {},
      catalog,
    });

    const userBytes = Buffer.from("# Edited after plan\n", "utf8");
    fs.writeFileSync(claudeMd, userBytes);
    const beforeApply = snapshotDir(ws.homeDir);

    assert.throws(
      () => applyInstallPlan({ plan, env: ws.env }),
      (err) => err?.code === "ERR_TARGET_CHANGED",
    );
    assert.deepEqual(fs.readFileSync(claudeMd), userBytes);
    assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeApply);
  });

  it("refuses with ERR_TARGET_CHANGED when CLAUDE.md is created after being planned as create", () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const catalog = loadCatalog(sourceRoot, ws.env);

    const plan = planInstall({
      sourceRoot,
      env: ws.env,
      selections: {
        orchestrators: ["claude-code"],
        genericFile: null,
        preset: catalog.presetById.get("anthropic"),
        workerId: "claude",
      },
      flags: {},
      catalog,
    });

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    const userBytes = Buffer.from("# User created before apply\n", "utf8");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, userBytes);
    const beforeApply = snapshotDir(ws.homeDir);

    assert.throws(
      () => applyInstallPlan({ plan, env: ws.env }),
      (err) => err?.code === "ERR_TARGET_CHANGED",
    );
    assert.deepEqual(fs.readFileSync(claudeMd), userBytes);
    assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeApply);
  });

  it("keeps backups and journal.json with err.rollbackErrors on failed restore, and later undoInterruptedRuns restores all", () => {
    const ws = makeWorkspace();
    const paths = harnessPaths(ws.env);
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const catalog = loadCatalog(sourceRoot, ws.env);

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    const originalBytes = Buffer.from("# Original user rules\n", "utf8");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, originalBytes);
    const before = snapshotDir(ws.homeDir);

    const plan = planInstall({
      sourceRoot,
      env: ws.env,
      selections: {
        orchestrators: ["claude-code"],
        genericFile: null,
        preset: catalog.presetById.get("anthropic"),
        workerId: "claude",
      },
      flags: {},
      catalog,
    });

    let caught = null;
    try {
      applyInstallPlan({
        plan,
        env: ws.env,
        onWriteStep(step) {
          if (step.phase === "manifest") {
            // Replace the already updated target with a non-empty folder so atomic rename fails on every OS and privilege level.
            fs.unlinkSync(claudeMd);
            fs.mkdirSync(claudeMd);
            fs.writeFileSync(path.join(claudeMd, "blocker.txt"), "obstacle\n", "utf8");
            const err = new Error("injected failure after target became a directory");
            err.code = "ERR_INJECTED";
            throw err;
          }
        },
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught, "applyInstallPlan must throw");
    assert.equal(caught.code, "ERR_INJECTED");
    assert.ok(Array.isArray(caught.rollbackErrors) && caught.rollbackErrors.length >= 1);
    assert.ok(caught.backupDir && fs.existsSync(caught.backupDir));
    assert.equal(fs.existsSync(path.join(caught.backupDir, "journal.json")), true);

    const backupFilesDir = path.join(caught.backupDir, "files");
    const backupFiles = fs.readdirSync(backupFilesDir);
    assert.equal(backupFiles.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(backupFilesDir, backupFiles[0])), originalBytes);
    assert.equal(findInterruptedRuns(paths).length, 1);

    fs.rmSync(claudeMd, { recursive: true, force: true });
    const kept = undoInterruptedRuns({ paths, env: ws.env });
    assert.deepEqual(kept, []);
    assert.deepEqual(findInterruptedRuns(paths), []);
    assertSnapshotsEqual(snapshotDir(ws.homeDir), before);
  });

  it("treats a dangling link at <skills>/clean-code-guard as a foreign skill folder and writes nothing to its target", () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, {
      compact: true,
      extraFiles: { "skills/clean-code-guard/SKILL.md": "# clean-code-guard\n" },
    });
    const catalog = loadCatalog(sourceRoot, ws.env);

    const danglingTarget = path.join(ws.homeDir, "missing-skill-target");
    const skillLink = path.join(ws.homeDir, ".claude", "skills", "clean-code-guard");
    fs.mkdirSync(danglingTarget, { recursive: true });
    fs.mkdirSync(path.dirname(skillLink), { recursive: true });
    fs.symlinkSync(danglingTarget, skillLink, process.platform === "win32" ? "junction" : "dir");
    fs.rmdirSync(danglingTarget);
    assert.equal(fs.existsSync(danglingTarget), false);
    assert.equal(fs.lstatSync(skillLink).isSymbolicLink(), true);

    const plan = planInstall({
      sourceRoot,
      env: ws.env,
      selections: {
        orchestrators: ["claude-code"],
        genericFile: null,
        preset: catalog.presetById.get("anthropic"),
        workerId: "claude",
      },
      flags: {},
      catalog,
    });
    const foreignItem = plan.items.find((item) => item.skillName === "clean-code-guard");
    assert.ok(foreignItem);
    assert.equal(foreignItem.action, "skip");
    assert.equal(foreignItem.foreignSkill, true);

    const outcome = applyInstallPlan({ plan, env: ws.env });
    assert.equal(outcome.notices.some((notice) => notice.includes("clean-code-guard")), true);
    assert.equal(fs.existsSync(danglingTarget), false, "nothing must be written to the dangling link target");
    assert.equal(fs.lstatSync(skillLink).isSymbolicLink(), true);

    const checkReport = checkInstall({ sourceRoot, env: ws.env, catalog });
    assert.equal(checkReport.ok, true);
    assert.equal(
      checkReport.entries.some(
        (entry) => entry.status === "skip" && entry.detail === 'foreign skill folder "clean-code-guard"',
      ),
      true,
    );
  });
});
