import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  deriveInstallEnv,
  formatHelpText,
  parseInstallArgs,
} from "../../lib/install/args.mjs";
import { formatBlock, insertBlock } from "../../lib/install/block.mjs";
import {
  formatPlan,
  planInstall,
  resolveInstallSelections,
  validateExplicitChoices,
} from "../../lib/install/plan.mjs";
import { loadCatalog, REQUIRED_APP_DIRS } from "../../lib/install/sources.mjs";
import {
  assertSnapshotsEqual,
  createFixtureSourceTree,
  createTempWorkspace,
  snapshotDir,
} from "./helpers.mjs";

const workspaces = [];

function makeWorkspace() {
  const ws = createTempWorkspace("cli-harness-plan-");
  workspaces.push(ws);
  return ws;
}

afterEach(() => {
  while (workspaces.length > 0) {
    workspaces.pop().cleanup();
  }
});

describe("lib/install/args.mjs exact CLI flag parsing and env derivation", () => {
  it("parses all documented flags and overrides CLI_HARNESS_HOME when --home is supplied", () => {
    const parsed = parseInstallArgs([
      "--orchestrators",
      "claude-code,codex,claude-code",
      "--worker",
      "opencode",
      "--preset",
      "local",
      "--home",
      "/tmp/demo-home",
      "--dry-run",
      "--yes",
      "--allow-codex-rules",
      "--force-policy",
      "--force-config",
      "--force-skills",
    ]);

    assert.deepEqual(parsed.orchestrators, ["claude-code", "codex"]);
    assert.equal(parsed.worker, "opencode");
    assert.equal(parsed.preset, "local");
    assert.equal(parsed.home, "/tmp/demo-home");
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.yes, true);
    assert.equal(parsed.allowCodexRules, true);
    assert.equal(parsed.forcePolicy, true);
    assert.equal(parsed.forceConfig, true);
    assert.equal(parsed.forceSkills, true);
    assert.equal(parsed.check, false);
    assert.equal(parsed.uninstall, false);

    const derived = deriveInstallEnv(
      { CLI_HARNESS_TEST: "1", CLI_HARNESS_HOME: "/should/be/cleared" },
      parsed.home,
    );
    assert.equal(derived.CLI_HARNESS_USER_HOME, path.resolve("/tmp/demo-home"));
    assert.equal(Object.hasOwn(derived, "CLI_HARNESS_HOME"), false);
    assert.equal(derived.CLI_HARNESS_TEST, "1");

    const help = formatHelpText();
    assert.equal(help.includes("--allow-codex-rules"), true);
    assert.equal(help.includes("--force-policy"), true);
  });

  it("rejects unknown flags (including --force), positionals, empty entries, and conflicting modes with exit 2", () => {
    const badArgLists = [
      ["--force"],
      ["--unknown-flag"],
      ["-y"],
      ["positional"],
      ["--orchestrators", ""],
      ["--orchestrators", "claude-code,"],
      ["--orchestrators", ",codex"],
      ["--worker", "   "],
      ["--preset", "bad\nvalue"],
      ["--home", ""],
      ["--generic-file", ""],
      ["--check", "--uninstall"],
      ["--check", "--dry-run"],
      ["--check", "--force-policy"],
      ["--uninstall", "--preset", "anthropic"],
      ["--uninstall", "--worker", "claude"],
      ["--uninstall", "--allow-codex-rules"],
      ["--uninstall", "--generic-file", "AGENT.md"],
    ];

    for (const argv of badArgLists) {
      assert.throws(
        () => parseInstallArgs(argv),
        (err) => err?.code === "ERR_USAGE" && err?.exitCode === 2,
        `expected ERR_USAGE exit 2 for ${JSON.stringify(argv)}`,
      );
    }
  });
});

describe("lib/install/plan.mjs read-only planning, validation, and deduplication", () => {
  it("rejects unknown orchestrators, workers, presets, and missing source folders without touching the home dir", () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root);
    const catalog = loadCatalog(sourceRoot, ws.env);
    const before = snapshotDir(ws.homeDir);

    assert.throws(
      () => validateExplicitChoices(parseInstallArgs(["--orchestrators", "bogus"]), catalog),
      (err) => err?.code === "ERR_USAGE" && err?.exitCode === 2,
    );
    assert.throws(
      () => validateExplicitChoices(parseInstallArgs(["--worker", "bogus"]), catalog),
      (err) => err?.code === "ERR_USAGE" && err?.exitCode === 2,
    );
    assert.throws(
      () => validateExplicitChoices(parseInstallArgs(["--preset", "bogus"]), catalog),
      (err) => err?.code === "ERR_USAGE" && err?.exitCode === 2,
    );
    assert.throws(
      () =>
        validateExplicitChoices(
          parseInstallArgs(["--orchestrators", "claude-code", "--generic-file", "AGENT.md"]),
          catalog,
        ),
      (err) => err?.code === "ERR_USAGE" && err?.exitCode === 2,
    );

    const incompleteSource = createFixtureSourceTree(ws.root, {
      version: "0.1.0-incomplete",
      omitDirs: ["bin", "live-board"],
    });
    assert.throws(
      () =>
        planInstall({
          sourceRoot: incompleteSource,
          env: ws.env,
          selections: { orchestrators: ["claude-code"], preset: catalog.presetById.get("anthropic"), workerId: "claude" },
        }),
      (err) =>
        err?.code === "ERR_MISSING_SOURCE_DIRS" &&
        err.missingDirs.includes("bin") &&
        err.missingDirs.includes("live-board"),
    );

    assertSnapshotsEqual(snapshotDir(ws.homeDir), before, "validation errors must not touch temp home");
  });

  it("plans a full fresh install including Codex sandbox rule isolation while touching nothing on disk", () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root);
    const catalog = loadCatalog(sourceRoot, ws.env);
    const before = snapshotDir(ws.homeDir);

    const selections = resolveInstallSelections({
      args: parseInstallArgs([
        "--orchestrators",
        "claude-code,codex",
        "--preset",
        "anthropic",
        "--dry-run",
      ]),
      catalog,
      existingManifest: null,
      configExists: false,
    });
    assert.deepEqual(selections.missing, []);

    const plan = planInstall({
      sourceRoot,
      env: ws.env,
      selections,
      flags: {},
      catalog,
    });

    assertSnapshotsEqual(snapshotDir(ws.homeDir), before, "planInstall must create zero files or folders");

    for (const dirName of REQUIRED_APP_DIRS) {
      assert.equal(
        plan.items.some((item) => item.category === "app" && item.relPath.startsWith(`${dirName}/`)),
        true,
        `expected app items for ${dirName}/`,
      );
    }
    assert.equal(plan.items.some((item) => item.category === "config" && item.action === "create"), true);
    assert.equal(
      plan.items.filter((item) => item.category === "policy" && item.action === "create").length,
      2,
    );
    assert.equal(plan.codexRuleItems.length, 1);
    assert.equal(plan.codexRuleItems[0].requiresSeparateApproval, true);
    assert.equal(plan.codexRuleItems[0].action, "create");

    const rendered = formatPlan(plan);
    assert.equal(rendered.includes("Codex sandbox rules (requires separate approval):"), true);
    assert.equal(rendered.includes("default.rules"), true);
    assert.equal(rendered.includes("CREATE"), true);
  });

  it("respects existing config.json, foreign skill folders, hand-edited blocks, and damaged markers", () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root);
    const catalog = loadCatalog(sourceRoot, ws.env);

    // Pre-populate existing config, foreign skill, and hand-edited policy block.
    const configPath = path.join(ws.homeDir, ".cli-harness", "config.json");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, '{"schema":"cli-harness.config.v1"}\n', "utf8");

    const foreignSkillFile = path.join(ws.homeDir, ".claude", "skills", "clean-code-guard", "SKILL.md");
    fs.mkdirSync(path.dirname(foreignSkillFile), { recursive: true });
    fs.writeFileSync(foreignSkillFile, "# Foreign user skill\n", "utf8");

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    const inserted = insertBlock("# User top\n", "Original policy");
    fs.writeFileSync(claudeMd, inserted.text.replace("Original policy", "Hand-edited policy"), "utf8");

    const before = snapshotDir(ws.homeDir);

    const selections = {
      orchestrators: ["claude-code"],
      genericFile: null,
      preset: catalog.presetById.get("anthropic"),
      workerId: "claude",
    };

    const safePlan = planInstall({ sourceRoot, env: ws.env, selections, flags: {}, catalog });
    assertSnapshotsEqual(snapshotDir(ws.homeDir), before, "safe plan must not touch disk");

    const configItem = safePlan.items.find((item) => item.category === "config");
    assert.equal(configItem.action, "skip");
    assert.match(configItem.reason, /--force-config/);

    const policyItem = safePlan.items.find((item) => item.category === "policy");
    assert.equal(policyItem.action, "skip");
    assert.match(policyItem.reason, /--force-policy/);

    const foreignSkip = safePlan.items.find((item) => item.foreignSkill === true && item.skillName === "clean-code-guard");
    assert.ok(foreignSkip);
    assert.equal(foreignSkip.action, "skip");
    assert.match(foreignSkip.reason, /--force-skills/);
    assert.equal(
      safePlan.items.some((item) => item.category === "skill" && item.skillName === "clean-code-guard" && item.action !== "skip"),
      false,
    );

    const forcedPlan = planInstall({
      sourceRoot,
      env: ws.env,
      selections,
      flags: { forceConfig: true, forcePolicy: true, forceSkills: true },
      catalog,
    });
    assert.equal(forcedPlan.items.find((item) => item.category === "config").action, "update");
    assert.equal(forcedPlan.items.find((item) => item.category === "policy").action, "update");
    assert.equal(
      forcedPlan.items.some((item) => item.category === "skill" && item.skillName === "clean-code-guard" && item.action === "update"),
      true,
    );

    // Damaged markers must refuse even when --force-policy is set.
    const validBlock = formatBlock("first").text;
    fs.writeFileSync(claudeMd, `${validBlock}\n${validBlock}\n`, "utf8");
    const beforeDamaged = snapshotDir(ws.homeDir);
    assert.throws(
      () =>
        planInstall({
          sourceRoot,
          env: ws.env,
          selections,
          flags: { forcePolicy: true },
          catalog,
        }),
      (err) => err?.code === "ERR_BLOCK_DUPLICATE" && err.message.includes(claudeMd),
    );
    assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeDamaged);

    for (const bytes of [Buffer.from("caf\xe9\n", "latin1"), Buffer.from("\ufeff# Notes\n", "utf16le")]) {
      fs.writeFileSync(claudeMd, bytes);
      assert.throws(
        () => planInstall({ sourceRoot, env: ws.env, selections, flags: { forcePolicy: true }, catalog }),
        (err) => err?.code === "ERR_NOT_UTF8",
      );
    }
  });

  it("refuses a preset whose models belong to another worker, but accepts one without models", () => {
    const ws = makeWorkspace();
    const catalog = loadCatalog(createFixtureSourceTree(ws.root), ws.env);
    assert.throws(
      () => validateExplicitChoices({ preset: "anthropic", worker: "codex" }, catalog),
      (err) => err?.exitCode === 2 && /does not fit --worker codex/.test(err.message),
    );
    assert.doesNotThrow(() => validateExplicitChoices({ preset: "anthropic", worker: "claude" }, catalog));
    assert.doesNotThrow(() => validateExplicitChoices({ preset: "local", worker: "codex" }, catalog));
  });

  it("deduplicates two orchestrators pointing to the same real instruction file or skills folder", (t) => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root);
    const catalog = loadCatalog(sourceRoot, ws.env);

    const claudeMd = path.join(ws.homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, "# Shared instructions\n", "utf8");

    // 1. Direct path collision via --generic-file pointing at claude-code's instruction file.
    const directPlan = planInstall({
      sourceRoot,
      env: ws.env,
      selections: {
        orchestrators: ["claude-code", "generic"],
        genericFile: claudeMd,
        preset: catalog.presetById.get("anthropic"),
        workerId: "claude",
      },
      flags: {},
      catalog,
    });
    const policyItems = directPlan.items.filter((item) => item.category === "policy");
    assert.equal(policyItems.length, 2);
    assert.equal(policyItems[0].action, "update");
    assert.equal(policyItems[1].action, "skip");
    assert.equal(policyItems[1].deduplicated, true);

    // 2. Symlinked skills directory collision: ~/.agents/skills -> ~/.claude/skills.
    const claudeSkills = path.join(ws.homeDir, ".claude", "skills");
    const codexSkillsParent = path.join(ws.homeDir, ".agents");
    const codexSkills = path.join(codexSkillsParent, "skills");
    fs.mkdirSync(claudeSkills, { recursive: true });
    fs.mkdirSync(codexSkillsParent, { recursive: true });

    try {
      fs.symlinkSync(claudeSkills, codexSkills, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      if (err?.code === "EPERM" || err?.code === "EACCES") {
        t.skip("symlink/junction creation not permitted in this environment");
        return;
      }
      throw err;
    }

    const before = snapshotDir(ws.homeDir);
    const symlinkPlan = planInstall({
      sourceRoot,
      env: ws.env,
      selections: {
        orchestrators: ["claude-code", "codex"],
        genericFile: null,
        preset: catalog.presetById.get("anthropic"),
        workerId: "claude",
      },
      flags: {},
      catalog,
    });
    assertSnapshotsEqual(snapshotDir(ws.homeDir), before);

    const skillCreates = symlinkPlan.items.filter((item) => item.category === "skill" && item.action === "create");
    const uniqueRealTargets = new Set(skillCreates.map((item) => item.realPath));
    assert.equal(skillCreates.length, uniqueRealTargets.size, "every real skill file must be planned at most once");
    assert.equal(
      symlinkPlan.items.some((item) => item.category === "skill" && item.deduplicated === true),
      true,
    );
  });

  it("formatPlan shows the real target of a linked folder or file", () => {
    const ws = makeWorkspace();
    // Resolve 8.3 short names on Windows so unlinked paths compare equal to their real paths.
    const realHome = fs.realpathSync.native(ws.homeDir);
    const env = { CLI_HARNESS_TEST: "1", CLI_HARNESS_USER_HOME: realHome };
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const catalog = loadCatalog(sourceRoot, env);

    const realClaudeDir = path.join(realHome, "shared-claude");
    const claudeDirLink = path.join(realHome, ".claude");
    fs.mkdirSync(realClaudeDir, { recursive: true });
    fs.writeFileSync(path.join(realClaudeDir, "CLAUDE.md"), "# Linked dir\n", "utf8");
    fs.symlinkSync(realClaudeDir, claudeDirLink, process.platform === "win32" ? "junction" : "dir");

    const plan = planInstall({
      sourceRoot,
      env,
      selections: {
        orchestrators: ["claude-code"],
        genericFile: null,
        preset: catalog.presetById.get("anthropic"),
        workerId: "claude",
      },
      flags: {},
      catalog,
    });
    const rendered = formatPlan(plan);

    const claudeTarget = path.join(claudeDirLink, "CLAUDE.md");
    const claudeReal = path.join(realClaudeDir, "CLAUDE.md");
    assert.equal(rendered.includes(`${claudeTarget} -> ${claudeReal}`), true, rendered);

    const configLine = rendered.split("\n").find((line) => line.includes("config.json"));
    assert.ok(configLine);
    assert.equal(configLine.includes(" -> "), false, `unlinked config.json must not show arrow: ${configLine}`);
  });
});
