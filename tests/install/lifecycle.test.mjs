import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";

import { runCli } from "../../install.mjs";
import { writeJsonAtomic } from "../../lib/json-store.mjs";
import { harnessPaths } from "../../lib/paths.mjs";
import { applyInstallPlan } from "../../lib/install/apply.mjs";
import { parseBlock } from "../../lib/install/block.mjs";
import { checkInstall, formatCheckReport } from "../../lib/install/check.mjs";
import { canonicalPathKey } from "../../lib/install/fs-ops.mjs";
import { loadManifest } from "../../lib/install/manifest.mjs";
import { planInstall } from "../../lib/install/plan.mjs";
import { loadCatalog } from "../../lib/install/sources.mjs";
import { applyUninstallPlan, planUninstall } from "../../lib/install/uninstall.mjs";
import {
  assertSnapshotsEqual,
  createFixtureSourceTree,
  createTempWorkspace,
  snapshotDir,
} from "./helpers.mjs";

const workspaces = [];

function makeWorkspace() {
  const ws = createTempWorkspace("cli-harness-lifecycle-");
  workspaces.push(ws);
  return ws;
}

function installClaudeFixture(ws, sourceRoot) {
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
  applyInstallPlan({ plan, env: ws.env });
  return catalog;
}

afterEach(() => {
  while (workspaces.length > 0) {
    workspaces.pop().cleanup();
  }
});

describe("lib/install/check.mjs drift detection", () => {
  it("exits 0 when clean and stays 0 when only config.json changes; exits 1 on real drift without mutating disk", () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const catalog = loadCatalog(sourceRoot, ws.env);
    const paths = harnessPaths(ws.env);

    // Before install -> check reports drift (exit 1) and writes nothing.
    const beforeMissing = snapshotDir(ws.homeDir);
    const missingReport = checkInstall({ sourceRoot, env: ws.env, catalog });
    assert.equal(missingReport.ok, false);
    assert.equal(missingReport.exitCode, 1);
    assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeMissing);

    // Install claude-code + codex WITHOUT Codex rules enabled.
    const selections = {
      orchestrators: ["claude-code", "codex"],
      genericFile: null,
      preset: catalog.presetById.get("anthropic"),
      workerId: "claude",
    };
    const plan = planInstall({ sourceRoot, env: ws.env, selections, flags: {}, catalog });
    applyInstallPlan({ plan, env: ws.env, allowCodexRules: false });

    const beforeCleanCheck = snapshotDir(ws.homeDir);
    const cleanReport = checkInstall({ sourceRoot, env: ws.env, catalog });
    assert.equal(cleanReport.ok, true, formatCheckReport(cleanReport));
    assert.equal(cleanReport.exitCode, 0);
    assert.equal(cleanReport.driftCount, 0);
    assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeCleanCheck);

    // Locked decision #15: changing valid values in config.json produces ZERO drift.
    writeJsonAtomic(
      paths.config,
      {
        schema: "cli-harness.config.v1",
        orchestrators: ["claude-code", "codex"],
        worker: "codex",
        tiers: {
          strong: { model: "demo-strong-v2" },
          standard: { model: null },
          reviewer: { model: "demo-review" },
          fast: { model: null },
        },
        watchdog: { stallMinutes: 30, longRunMinutes: 120 },
        board: { port: 4777, statusDirs: [], language: "ar" },
      },
      { env: ws.env },
    );
    const afterConfigEdit = checkInstall({ sourceRoot, env: ws.env, catalog });
    assert.equal(afterConfigEdit.ok, true, "editing config.json must not cause drift");
    assert.equal(afterConfigEdit.exitCode, 0);

    // Hand-editing a policy block causes drift (exit 1).
    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    const originalClaude = fs.readFileSync(claudeMd, "utf8");
    fs.writeFileSync(claudeMd, originalClaude.replace("## 1. Tiers", "## 1. Edited Tiers"), "utf8");
    const beforeDriftCheck = snapshotDir(ws.homeDir);
    const policyDrift = checkInstall({ sourceRoot, env: ws.env, catalog });
    assert.equal(policyDrift.ok, false);
    assert.equal(policyDrift.exitCode, 1);
    assert.equal(policyDrift.entries.some((e) => e.status === "drift" && /edited by hand/.test(e.detail)), true);
    assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeDriftCheck);
    fs.writeFileSync(claudeMd, originalClaude, "utf8");

    // Modifying an installed app file causes drift (exit 1).
    const relayPath = path.join(paths.app, "bin", "relay.mjs");
    fs.appendFileSync(relayPath, "// local tweak\n", "utf8");
    const appDrift = checkInstall({ sourceRoot, env: ws.env, catalog });
    assert.equal(appDrift.ok, false);
    assert.equal(appDrift.exitCode, 1);
    assert.equal(appDrift.entries.some((e) => e.status === "drift" && e.path === relayPath), true);

    // Corrupt config.json causes drift (exit 1).
    fs.writeFileSync(paths.config, "{bad json\n", "utf8");
    const configDrift = checkInstall({ sourceRoot, env: ws.env, catalog });
    assert.equal(configDrift.ok, false);
    assert.equal(configDrift.entries.some((e) => e.status === "drift" && e.path === paths.config), true);
  });

  it("reports drift when config.json names a worker that does not exist", () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const paths = harnessPaths(ws.env);
    const catalog = installClaudeFixture(ws, sourceRoot);

    const baseConfig = JSON.parse(fs.readFileSync(paths.config, "utf8"));
    writeJsonAtomic(paths.config, { ...baseConfig, worker: "no-such-worker" }, { env: ws.env });
    const beforeCheck = snapshotDir(ws.homeDir);

    const report = checkInstall({ sourceRoot, env: ws.env, catalog });
    assert.equal(report.ok, false);
    assert.equal(report.exitCode, 1);
    assert.equal(
      report.entries.some(
        (entry) => entry.status === "drift" && entry.path === paths.config && /no-such-worker/.test(entry.detail),
      ),
      true,
      formatCheckReport(report),
    );
    assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeCheck);

    // Also catches a non-existent worker referenced only by a single tier override.
    writeJsonAtomic(
      paths.config,
      {
        ...baseConfig,
        worker: "claude",
        tiers: { ...baseConfig.tiers, reviewer: { ...baseConfig.tiers.reviewer, worker: "missing-tier-worker" } },
      },
      { env: ws.env },
    );
    const tierReport = checkInstall({ sourceRoot, env: ws.env, catalog });
    assert.equal(tierReport.ok, false);
    assert.equal(
      tierReport.entries.some(
        (entry) => entry.status === "drift" && entry.path === paths.config && /missing-tier-worker/.test(entry.detail),
      ),
      true,
      formatCheckReport(tierReport),
    );
  });

  it("reports drift when a custom worker file is invalid", () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const paths = harnessPaths(ws.env);
    const catalog = installClaudeFixture(ws, sourceRoot);

    fs.writeFileSync(
      path.join(paths.workers, "custom-bad.json"),
      JSON.stringify({ schema: "cli-harness.worker.v1", id: "custom-bad" }),
      "utf8",
    );
    const baseConfig = JSON.parse(fs.readFileSync(paths.config, "utf8"));
    writeJsonAtomic(paths.config, { ...baseConfig, worker: "custom-bad" }, { env: ws.env });
    const beforeCheck = snapshotDir(ws.homeDir);

    const report = checkInstall({ sourceRoot, env: ws.env, catalog });
    assert.equal(report.ok, false);
    assert.equal(report.exitCode, 1);
    assert.equal(
      report.entries.some(
        (entry) => entry.status === "drift" && entry.path === paths.config && /Invalid worker driver/.test(entry.detail),
      ),
      true,
      formatCheckReport(report),
    );
    assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeCheck);
  });

  it('reports drift when "generic" has no instruction file', () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const paths = harnessPaths(ws.env);
    const catalog = installClaudeFixture(ws, sourceRoot);

    const { manifest } = loadManifest(paths.manifest);
    writeJsonAtomic(
      paths.manifest,
      { ...manifest, orchestrators: ["claude-code", "generic"], genericFile: null },
      { env: ws.env },
    );
    const beforeCheck = snapshotDir(ws.homeDir);

    const report = checkInstall({ sourceRoot, env: ws.env, catalog });
    assert.equal(report.ok, false);
    assert.equal(report.exitCode, 1);
    assert.equal(
      report.entries.some(
        (entry) =>
          entry.status === "drift" &&
          entry.path === paths.manifest &&
          /generic orchestrator has no instruction file/.test(entry.detail),
      ),
      true,
      formatCheckReport(report),
    );
    assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeCheck);
  });
});

describe("upgrade over older version", () => {
  it("replaces unchanged manifest files, keeps locally modified ones, removes obsolete ones, and never touches config.json without --force-config", () => {
    const ws = makeWorkspace();
    const paths = harnessPaths(ws.env);
    const sourceV1 = createFixtureSourceTree(ws.root, {
      version: "0.1.0",
      compact: true,
      extraFiles: {
        "lib/obsolete-module.mjs": "export const obsolete = 1;\n",
        "lib/kept-modified.mjs": "export const v = 1;\n",
        "skills/worker-delegate/references/old-guide.md": "# old guide\n",
      },
    });
    const catalogV1 = loadCatalog(sourceV1, ws.env);
    const selections = {
      orchestrators: ["claude-code"],
      genericFile: null,
      preset: catalogV1.presetById.get("anthropic"),
      workerId: "claude",
    };

    const planV1 = planInstall({ sourceRoot: sourceV1, env: ws.env, selections, flags: {}, catalog: catalogV1 });
    applyInstallPlan({ plan: planV1, env: ws.env });

    // Customize config.json, one app file, one skill file, and the policy block.
    const customConfig = {
      schema: "cli-harness.config.v1",
      orchestrators: ["claude-code"],
      worker: "codex",
      tiers: {
        strong: { model: "acme-custom-strong" },
        standard: { model: null },
        reviewer: { model: null },
        fast: { model: null },
      },
      watchdog: { stallMinutes: 42, longRunMinutes: 90 },
      board: { port: 4888, statusDirs: [], language: "en" },
    };
    writeJsonAtomic(paths.config, customConfig, { env: ws.env });
    const customConfigBytes = fs.readFileSync(paths.config);

    const modifiedAppFile = path.join(paths.app, "lib", "kept-modified.mjs");
    fs.writeFileSync(modifiedAppFile, "export const v = 'user-custom';\n", "utf8");

    const modifiedSkillFile = path.join(ws.homeDir, ".claude", "skills", "worker-delegate", "SKILL.md");
    fs.writeFileSync(modifiedSkillFile, "# User edited skill\n", "utf8");

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    fs.writeFileSync(
      claudeMd,
      fs.readFileSync(claudeMd, "utf8").replace("When unsure", "When in doubt (hand edit)"),
      "utf8",
    );

    // Prepare v2 source tree: relay updated, kept-modified updated, obsolete-module and old-guide removed, new-v2 added.
    const sourceV2 = createFixtureSourceTree(ws.root, {
      version: "0.2.0",
      compact: true,
      extraFiles: {
        "bin/relay.mjs": '#!/usr/bin/env node\nconsole.log("fixture relay 0.2.0");\n',
        "lib/kept-modified.mjs": "export const v = 2;\n",
        "lib/new-v2.mjs": "export const fresh = true;\n",
      },
    });
    const catalogV2 = loadCatalog(sourceV2, ws.env);

    // Safe upgrade without --force-* flags.
    const upgradePlan = planInstall({ sourceRoot: sourceV2, env: ws.env, selections, flags: {}, catalog: catalogV2 });
    const upgradeOutcome = applyInstallPlan({ plan: upgradePlan, env: ws.env });

    assert.equal(upgradeOutcome.changed, true);
    assert.equal(upgradeOutcome.boardStopped, true);

    // Unchanged manifest file updated; new file created; obsolete files removed.
    assert.match(fs.readFileSync(path.join(paths.app, "bin", "relay.mjs"), "utf8"), /0\.2\.0/);
    assert.equal(fs.existsSync(path.join(paths.app, "lib", "new-v2.mjs")), true);
    assert.equal(fs.existsSync(path.join(paths.app, "lib", "obsolete-module.mjs")), false);
    assert.equal(
      fs.existsSync(path.join(ws.homeDir, ".claude", "skills", "worker-delegate", "references", "old-guide.md")),
      false,
    );

    // Locally modified files and config.json kept untouched and reported in notices.
    assert.deepEqual(fs.readFileSync(paths.config), customConfigBytes);
    assert.equal(fs.readFileSync(modifiedAppFile, "utf8"), "export const v = 'user-custom';\n");
    assert.equal(fs.readFileSync(modifiedSkillFile, "utf8"), "# User edited skill\n");
    assert.equal(fs.readFileSync(claudeMd, "utf8").includes("When in doubt (hand edit)"), true);
    assert.equal(upgradeOutcome.notices.some((n) => n.includes("kept-modified.mjs")), true);
    assert.equal(upgradeOutcome.notices.some((n) => n.includes("SKILL.md")), true);
    assert.equal(upgradeOutcome.notices.some((n) => n.includes("CLAUDE.md")), true);

    // Forced upgrade with --force-policy and --force-skills overwrites those two while still keeping config.json!
    const forcedPlan = planInstall({
      sourceRoot: sourceV2,
      env: ws.env,
      selections,
      flags: { forcePolicy: true, forceSkills: true },
      catalog: catalogV2,
    });
    applyInstallPlan({ plan: forcedPlan, env: ws.env });

    assert.deepEqual(fs.readFileSync(paths.config), customConfigBytes, "config.json still untouched without --force-config");
    assert.equal(parseBlock(fs.readFileSync(claudeMd, "utf8")).intact, true);
    assert.match(fs.readFileSync(modifiedSkillFile, "utf8"), /worker-delegate \(0\.2\.0\)/);
  });

  it("upgrades and checks a linked skill folder that was installed with forceSkills", () => {
    const ws = makeWorkspace();
    const sourceV1 = createFixtureSourceTree(ws.root, {
      version: "0.1.0",
      compact: true,
      extraFiles: { "skills/worker-delegate/references/old.md": "# old ref\n" },
    });
    const sourceV2 = createFixtureSourceTree(ws.root, {
      version: "0.2.0",
      compact: true,
    });
    const catalogV1 = loadCatalog(sourceV1, ws.env);
    const catalogV2 = loadCatalog(sourceV2, ws.env);

    const realSkillDir = path.join(ws.homeDir, "linked-worker-delegate");
    const skillLink = path.join(ws.homeDir, ".claude", "skills", "worker-delegate");
    fs.mkdirSync(realSkillDir, { recursive: true });
    fs.mkdirSync(path.dirname(skillLink), { recursive: true });
    fs.symlinkSync(realSkillDir, skillLink, process.platform === "win32" ? "junction" : "dir");

    const selections = {
      orchestrators: ["claude-code"],
      genericFile: null,
      preset: catalogV1.presetById.get("anthropic"),
      workerId: "claude",
    };

    const planV1 = planInstall({
      sourceRoot: sourceV1,
      env: ws.env,
      selections,
      flags: { forceSkills: true },
      catalog: catalogV1,
    });
    applyInstallPlan({ plan: planV1, env: ws.env });
    assert.match(fs.readFileSync(path.join(realSkillDir, "SKILL.md"), "utf8"), /0\.1\.0/);
    assert.equal(fs.existsSync(path.join(realSkillDir, "references", "old.md")), true);

    // Next run without forceSkills must recognize the linked skill as managed, upgrade it, and remove obsolete files.
    const planV2 = planInstall({
      sourceRoot: sourceV2,
      env: ws.env,
      selections,
      flags: {},
      catalog: catalogV2,
    });
    applyInstallPlan({ plan: planV2, env: ws.env });
    assert.equal(fs.lstatSync(skillLink).isSymbolicLink(), true);
    assert.match(fs.readFileSync(path.join(realSkillDir, "SKILL.md"), "utf8"), /0\.2\.0/);
    assert.equal(fs.existsSync(path.join(realSkillDir, "references", "old.md")), false);

    const cleanCheck = checkInstall({ sourceRoot: sourceV2, env: ws.env, catalog: catalogV2 });
    assert.equal(cleanCheck.ok, true, formatCheckReport(cleanCheck));
    assert.equal(
      cleanCheck.entries.some(
        (entry) => entry.status === "ok" && entry.path === path.join(skillLink, "SKILL.md"),
      ),
      true,
      formatCheckReport(cleanCheck),
    );

    // Editing the linked skill file must trigger drift rather than being skipped as foreign.
    fs.appendFileSync(path.join(realSkillDir, "SKILL.md"), "\n# local edit\n", "utf8");
    const driftCheck = checkInstall({ sourceRoot: sourceV2, env: ws.env, catalog: catalogV2 });
    assert.equal(driftCheck.ok, false);
    assert.equal(
      driftCheck.entries.some(
        (entry) => entry.status === "drift" && entry.path === path.join(skillLink, "SKILL.md"),
      ),
      true,
      formatCheckReport(driftCheck),
    );
  });

  it("upgrades codex too when claude-code,codex was installed and upgraded with only claude-code", () => {
    const ws = makeWorkspace();
    const paths = harnessPaths(ws.env);
    const sourceV1 = createFixtureSourceTree(ws.root, {
      version: "0.1.0",
      compact: true,
    });
    const sourceV2 = createFixtureSourceTree(ws.root, {
      version: "0.2.0",
      compact: true,
      extraFiles: {
        "orchestrators/codex/preamble.md": "# Codex v2 preamble\n",
      },
    });
    const catalogV1 = loadCatalog(sourceV1, ws.env);
    const catalogV2 = loadCatalog(sourceV2, ws.env);

    const planV1 = planInstall({
      sourceRoot: sourceV1,
      env: ws.env,
      selections: {
        orchestrators: ["claude-code", "codex"],
        genericFile: null,
        preset: catalogV1.presetById.get("anthropic"),
        workerId: "claude",
      },
      flags: {},
      catalog: catalogV1,
    });
    applyInstallPlan({ plan: planV1, env: ws.env });

    const planV2 = planInstall({
      sourceRoot: sourceV2,
      env: ws.env,
      selections: {
        orchestrators: ["claude-code"],
        genericFile: null,
        preset: null,
        workerId: null,
      },
      flags: {},
      catalog: catalogV2,
    });
    applyInstallPlan({ plan: planV2, env: ws.env });

    const codexMd = path.join(ws.homeDir, ".codex", "AGENTS.md");
    const codexSkill = path.join(ws.homeDir, ".agents", "skills", "worker-delegate", "SKILL.md");
    assert.equal(fs.readFileSync(codexMd, "utf8").includes("# Codex v2 preamble"), true);
    assert.equal(parseBlock(fs.readFileSync(codexMd, "utf8")).intact, true);
    assert.match(fs.readFileSync(codexSkill, "utf8"), /0\.2\.0/);
    assert.deepEqual(loadManifest(paths.manifest).manifest.orchestrators, ["claude-code", "codex"]);

    const checkReport = checkInstall({ sourceRoot: sourceV2, env: ws.env, catalog: catalogV2 });
    assert.equal(checkReport.ok, true, formatCheckReport(checkReport));
    assert.equal(checkReport.exitCode, 0);
  });

  it("refuses a different --generic-file with exitCode 2 and leaves the home unchanged", async () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const catalog = loadCatalog(sourceRoot, ws.env);

    const firstGeneric = path.join(ws.homeDir, "first-agent.md");
    const secondGeneric = path.join(ws.homeDir, "second-agent.md");

    const planV1 = planInstall({
      sourceRoot,
      env: ws.env,
      selections: {
        orchestrators: ["generic"],
        genericFile: firstGeneric,
        preset: catalog.presetById.get("anthropic"),
        workerId: "claude",
      },
      flags: {},
      catalog,
    });
    applyInstallPlan({ plan: planV1, env: ws.env });

    const before = snapshotDir(ws.homeDir);

    assert.throws(
      () =>
        planInstall({
          sourceRoot,
          env: ws.env,
          selections: {
            orchestrators: ["generic"],
            genericFile: secondGeneric,
            preset: null,
            workerId: null,
          },
          flags: {},
          catalog,
        }),
      (err) => err?.code === "ERR_USAGE" && err?.exitCode === 2 && /--generic-file/.test(err.message),
    );

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stderrChunks = [];
    stderr.on("data", (chunk) => stderrChunks.push(chunk));
    const exitCode = await runCli(
      ["--orchestrators", "generic", "--generic-file", secondGeneric, "--home", ws.homeDir, "--yes"],
      { env: ws.env, sourceRoot, isTTY: false, stdin: new PassThrough(), stdout, stderr },
    );
    assert.equal(exitCode, 2);
    assert.match(Buffer.concat(stderrChunks).toString("utf8"), /--generic-file/);
    assert.equal(fs.existsSync(secondGeneric), false);
    assertSnapshotsEqual(snapshotDir(ws.homeDir), before);
  });
});

describe("lib/install/uninstall.mjs byte-exact restore, safety, and rollback", () => {
  it("restores pre-existing files byte-for-byte, deletes empty created files, keeps user additions and config.json", () => {
    const ws = makeWorkspace();
    const stopLog = path.join(ws.root, "uninstall-stops.log");
    const env = { ...ws.env, FIXTURE_BOARD_STOP_LOG: stopLog };
    const paths = harnessPaths(env);
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const catalog = loadCatalog(sourceRoot, env);

    // Pre-existing CLAUDE.md with UTF-8 BOM, CRLF, and NO trailing newline, plus custom POSIX mode.
    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    const originalClaudeText = "\uFEFF# Acme Studio\r\nDo not alter these exact bytes.";
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, originalClaudeText, "utf8");
    if (process.platform !== "win32") {
      fs.chmodSync(claudeMd, 0o640);
    }

    // Generic file does NOT exist yet (installer will create it, then user adds a note after install).
    const genericMd = path.join(ws.homeDir, "notes", "AGENT.md");

    const beforeInstallClaudeDir = snapshotDir(path.join(ws.homeDir, ".claude"));

    const plan = planInstall({
      sourceRoot,
      env,
      selections: {
        orchestrators: ["claude-code", "codex", "generic"],
        genericFile: genericMd,
        preset: catalog.presetById.get("openai"),
        workerId: "codex",
      },
      flags: {},
      catalog,
    });
    applyInstallPlan({ plan, env, allowCodexRules: true });

    // User adds text to the installer-created genericMd (so uninstall must KEEP the file with only user text).
    fs.appendFileSync(genericMd, "\n# User added after install\n", "utf8");

    // Codex AGENTS.md and default.rules were created by installer and NOT edited -> uninstall must DELETE them!
    const codexMd = path.join(ws.homeDir, ".codex", "AGENTS.md");
    const codexRules = path.join(ws.homeDir, ".codex", "rules", "default.rules");
    assert.equal(fs.existsSync(codexMd), true);
    assert.equal(fs.existsSync(codexRules), true);

    // Uninstall without --force-config: preserves config.json, restores CLAUDE.md byte-for-byte, deletes empty created files.
    const uninstallPlan = planUninstall({ env, flags: {} });
    const uninstallOutcome = applyUninstallPlan({ plan: uninstallPlan, env, sourceRoot });

    assert.equal(uninstallOutcome.changed, true);
    assert.equal(uninstallOutcome.boardStopped, true);
    assert.equal(fs.readFileSync(stopLog, "utf8").trim(), ws.homeDir);

    assert.equal(fs.readFileSync(claudeMd, "utf8"), originalClaudeText);
    assertSnapshotsEqual(
      snapshotDir(path.join(ws.homeDir, ".claude")),
      beforeInstallClaudeDir,
      "~/.claude must match pre-install snapshot byte-for-byte and mode-for-mode",
    );

    assert.equal(fs.existsSync(codexMd), false, "installer-created AGENTS.md with no user text must be deleted");
    assert.equal(fs.existsSync(codexRules), false, "installer-created default.rules with no user text must be deleted");
    assert.equal(fs.existsSync(path.join(ws.homeDir, ".codex")), false, "empty installer-created .codex removed");
    assert.equal(fs.existsSync(path.join(ws.homeDir, ".agents")), false, "empty installer-created .agents removed");
    assert.equal(fs.existsSync(paths.app), false, "app/ removed");

    assert.equal(fs.existsSync(genericMd), true, "file with user-added text must be preserved");
    assert.equal(fs.readFileSync(genericMd, "utf8"), "\n# User added after install\n");

    // config.json is preserved until --force-config is passed.
    assert.equal(fs.existsSync(paths.config), true);
    assert.equal(loadManifest(paths.manifest).exists, true);

    // Second uninstall with --force-config removes config.json and install-manifest.json.
    const secondPlan = planUninstall({ env, flags: { forceConfig: true } });
    const secondOutcome = applyUninstallPlan({ plan: secondPlan, env });
    assert.equal(secondOutcome.changed, true);
    assert.equal(secondOutcome.manifestRemoved, true);
    assert.equal(fs.existsSync(paths.config), false);
    assert.equal(fs.existsSync(paths.manifest), false);

    // Third uninstall when nothing is installed is a clean read-only no-op.
    const beforeNoop = snapshotDir(ws.homeDir);
    const noopPlan = planUninstall({ env, flags: {} });
    assert.equal(noopPlan.installed, false);
    const noopOutcome = applyUninstallPlan({ plan: noopPlan, env });
    assert.equal(noopOutcome.changed, false);
    assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeNoop);
  });

  it("uninstall keeps locally modified skill files and hand-edited blocks unless matching --force-* flags are passed", () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const catalog = loadCatalog(sourceRoot, ws.env);

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, "# User header\n", "utf8");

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
    applyInstallPlan({ plan, env: ws.env });

    // Edit policy block and one skill file locally.
    fs.writeFileSync(
      claudeMd,
      fs.readFileSync(claudeMd, "utf8").replace("When unsure", "Custom hand edit"),
      "utf8",
    );
    const skillFile = path.join(ws.homeDir, ".claude", "skills", "worker-delegate", "SKILL.md");
    fs.writeFileSync(skillFile, "# Custom local skill edit\n", "utf8");

    const safeUninstall = applyUninstallPlan({
      plan: planUninstall({ env: ws.env, flags: {} }),
      env: ws.env,
    });
    assert.equal(safeUninstall.changed, true);
    assert.equal(fs.readFileSync(claudeMd, "utf8").includes("Custom hand edit"), true);
    assert.equal(fs.readFileSync(skillFile, "utf8"), "# Custom local skill edit\n");

    const forcedUninstall = applyUninstallPlan({
      plan: planUninstall({ env: ws.env, flags: { forcePolicy: true, forceSkills: true, forceConfig: true } }),
      env: ws.env,
    });
    assert.equal(forcedUninstall.manifestRemoved, true);
    assert.equal(fs.readFileSync(claudeMd, "utf8"), "# User header\n");
    assert.equal(fs.existsSync(skillFile), false);
  });

  it("rolls back completely on injected failure at EVERY SINGLE write step during uninstall", () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const catalog = loadCatalog(sourceRoot, ws.env);

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, "# Preserve me\n", "utf8");

    const plan = planInstall({
      sourceRoot,
      env: ws.env,
      selections: {
        orchestrators: ["claude-code", "codex"],
        genericFile: null,
        preset: catalog.presetById.get("openai"),
        workerId: "codex",
      },
      flags: {},
      catalog,
    });
    applyInstallPlan({ plan, env: ws.env, allowCodexRules: true });

    // Probe total uninstall write steps on an identical workspace.
    const probeWs = makeWorkspace();
    const probePlan = planInstall({
      sourceRoot,
      env: probeWs.env,
      selections: {
        orchestrators: ["claude-code", "codex"],
        genericFile: null,
        preset: catalog.presetById.get("openai"),
        workerId: "codex",
      },
      flags: {},
      catalog,
    });
    applyInstallPlan({ plan: probePlan, env: probeWs.env, allowCodexRules: true });
    const probeUninstall = applyUninstallPlan({
      plan: planUninstall({ env: probeWs.env, flags: { forceConfig: true } }),
      env: probeWs.env,
    });
    const totalSteps = probeUninstall.totalWriteSteps;
    assert.ok(totalSteps >= 5, `expected >= 5 uninstall write steps, got ${totalSteps}`);

    const installedSnapshot = snapshotDir(ws.homeDir);
    for (let failAt = 0; failAt < totalSteps; failAt += 1) {
      const uPlan = planUninstall({ env: ws.env, flags: { forceConfig: true } });
      assert.throws(
        () =>
          applyUninstallPlan({
            plan: uPlan,
            env: ws.env,
            onWriteStep(step) {
              if (step.index === failAt) {
                const err = new Error(`injected uninstall failure at step ${failAt} (${step.phase})`);
                err.code = "ERR_INJECTED";
                throw err;
              }
            },
          }),
        (err) => err?.code === "ERR_INJECTED",
      );
      assertSnapshotsEqual(
        snapshotDir(ws.homeDir),
        installedSnapshot,
        `uninstall rollback failed at write step ${failAt}`,
      );
    }
  });

  it("refuses uninstall with ERR_TARGET_CHANGED when a planned file is edited before apply", () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, "# Original notes\n", "utf8");
    installClaudeFixture(ws, sourceRoot);

    const uninstallPlan = planUninstall({ env: ws.env, flags: { forceConfig: true } });

    fs.appendFileSync(claudeMd, "\n# Edited after uninstall plan\n", "utf8");
    const editedBytes = fs.readFileSync(claudeMd);
    const beforeApply = snapshotDir(ws.homeDir);

    assert.throws(
      () => applyUninstallPlan({ plan: uninstallPlan, env: ws.env, sourceRoot }),
      (err) => err?.code === "ERR_TARGET_CHANGED",
    );
    assert.deepEqual(fs.readFileSync(claudeMd), editedBytes);
    assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeApply);
  });

  it("leaves a user junction or symlink in place of a folder listed in createdDirs during uninstall", () => {
    const ws = makeWorkspace();
    const paths = harnessPaths(ws.env);
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    installClaudeFixture(ws, sourceRoot);

    const skillsDir = path.join(ws.homeDir, ".claude", "skills");
    const { manifest } = loadManifest(paths.manifest);
    assert.equal(
      manifest.createdDirs.some((dir) => canonicalPathKey(dir) === canonicalPathKey(fs.realpathSync.native(skillsDir))),
      true,
      "manifest.createdDirs must include the installed skills folder",
    );

    // Replace the installer-created skills folder with a user junction/symlink pointing to a non-empty folder.
    const userSkillsDir = path.join(ws.homeDir, "user-skills");
    fs.cpSync(skillsDir, userSkillsDir, { recursive: true });
    fs.writeFileSync(path.join(userSkillsDir, "keep.txt"), "user file\n", "utf8");
    fs.rmSync(skillsDir, { recursive: true, force: true });
    fs.symlinkSync(userSkillsDir, skillsDir, process.platform === "win32" ? "junction" : "dir");

    const outcome = applyUninstallPlan({
      plan: planUninstall({ env: ws.env, flags: { forceConfig: true } }),
      env: ws.env,
      sourceRoot,
    });

    assert.equal(outcome.changed, true);
    assert.equal(fs.lstatSync(skillsDir).isSymbolicLink(), true, "user junction/symlink must stay in place");
    assert.equal(fs.readFileSync(path.join(userSkillsDir, "keep.txt"), "utf8"), "user file\n");
    assert.equal(fs.existsSync(path.join(ws.homeDir, ".claude", "CLAUDE.md")), false);
    assert.equal(fs.existsSync(paths.app), false);
  });

  it("empties the block instead of deleting when an installer-created CLAUDE.md was replaced by a file symlink", (t) => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    installClaudeFixture(ws, sourceRoot);

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    const realFile = path.join(ws.homeDir, "dotfiles", "CLAUDE.md");
    fs.mkdirSync(path.dirname(realFile), { recursive: true });
    fs.writeFileSync(realFile, fs.readFileSync(claudeMd));
    fs.unlinkSync(claudeMd);

    try {
      fs.symlinkSync(realFile, claudeMd, "file");
    } catch (err) {
      if (err?.code === "EPERM" || err?.code === "EACCES") {
        // node:test does not run afterEach for tests that call t.skip().
        ws.cleanup();
        t.skip("file symlink creation is not permitted on this platform without elevated privileges or Developer Mode");
        return;
      }
      throw err;
    }

    const uninstallPlan = planUninstall({ env: ws.env, flags: { forceConfig: true } });
    const policyItem = uninstallPlan.items.find((item) => item.category === "policy");
    assert.equal(policyItem.action, "update");

    applyUninstallPlan({ plan: uninstallPlan, env: ws.env, sourceRoot });
    assert.equal(fs.lstatSync(claudeMd).isSymbolicLink(), true, "file symlink must stay in place");
    assert.equal(fs.existsSync(realFile), true, "symlink target file must not be deleted");
    assert.equal(fs.readFileSync(realFile, "utf8"), "");
  });
});
