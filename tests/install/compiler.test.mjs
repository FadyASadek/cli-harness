import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { writeFileAtomic, writeJsonAtomic } from "../../lib/json-store.mjs";
import { loadOrchestrators } from "../../lib/orchestrators.mjs";
import { harnessPaths } from "../../lib/paths.mjs";
import { parseBlock, insertBlock } from "../../lib/install/block.mjs";
import {
  compilePolicy,
  compileRuleBlock,
  escapeStarlarkString,
  renderTemplate,
} from "../../lib/install/compiler.mjs";
import { assertSnapshotsEqual, snapshotDir } from "./helpers.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tempDirs = [];

function makeTempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-harness-compiler-"));
  tempDirs.push(dir);
  return {
    root: dir,
    env: {
      CLI_HARNESS_TEST: "1",
      CLI_HARNESS_USER_HOME: dir,
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("lib/install/compiler.mjs policy and rule compilation", () => {
  it("compiles policy for all four orchestrators with exact paths, no model names, and config independence", () => {
    const { root, env } = makeTempHome();
    const specialHome = path.join(root, "acme-$&-home");
    const specialEnv = { CLI_HARNESS_TEST: "1", CLI_HARNESS_USER_HOME: specialHome };
    const paths = harnessPaths(specialEnv);
    const adapters = loadOrchestrators();

    const modelSubstrings = ["opus", "sonnet", "haiku", "deepseek", "glm-", "gemini-4", "gpt-"];

    for (const orchestrator of adapters) {
      const beforeCompile = snapshotDir(root);
      const compiled = compilePolicy({ sourceRoot: REPO_ROOT, orchestrator, env: specialEnv });
      assertSnapshotsEqual(snapshotDir(root), beforeCompile, `compilePolicy must not mutate disk (${orchestrator.id})`);
      assert.match(compiled.hash, /^[0-9a-f]{64}$/);
      assert.equal(compiled.content.includes("{{"), false, `${orchestrator.id} has unreplaced placeholders`);
      assert.equal(compiled.content.includes("acme-$&-home"), true, "preserves $& literally in paths");
      assert.equal(compiled.content.includes("bin/relay.mjs"), true);
      assert.equal(compiled.content.includes("live-board/board-cli.mjs"), true);
      assert.equal(compiled.content.includes("config.json"), true);

      for (const modelToken of modelSubstrings) {
        assert.equal(
          compiled.content.toLowerCase().includes(modelToken),
          false,
          `compiled policy for ${orchestrator.id} must not hardcode model "${modelToken}"`,
        );
      }

      // Changing config.json must NOT cause policy hash drift (locked decision #15).
      writeJsonAtomic(
        paths.config,
        {
          schema: "cli-harness.config.v1",
          orchestrators: [orchestrator.id],
          worker: "claude",
          tiers: {
            strong: { model: "demo-strong-model" },
            standard: { model: "demo-standard-model" },
            reviewer: { model: null },
            fast: { model: null },
          },
          watchdog: { stallMinutes: 10, longRunMinutes: 60 },
          board: { port: 4999, statusDirs: [], language: "ar" },
        },
        { env: specialEnv },
      );
      const afterConfigChange = compilePolicy({ sourceRoot: REPO_ROOT, orchestrator, env: specialEnv });
      assert.equal(afterConfigChange.hash, compiled.hash);
      assert.equal(afterConfigChange.content, compiled.content);

      // Compiled policy round-trips cleanly through insertBlock + parseBlock.
      const embedded = insertBlock("# User notes\n", compiled.content);
      const parsed = parseBlock(embedded.text);
      assert.equal(parsed.found, true);
      assert.equal(parsed.intact, true);
      assert.equal(parsed.declaredHash, compiled.hash);
    }
  });

  it("compiles Codex default.rules with forward-slash paths and Starlark string escaping", () => {
    const { root, env } = makeTempHome();
    const codex = loadOrchestrators().find((entry) => entry.id === "codex");
    assert.ok(codex && codex.ruleBlocks.length === 1);

    const beforeCompile = snapshotDir(root);
    const compiled = compileRuleBlock({
      sourceRoot: REPO_ROOT,
      orchestrator: codex,
      ruleBlock: codex.ruleBlocks[0],
      env,
    });
    assertSnapshotsEqual(snapshotDir(root), beforeCompile, "compileRuleBlock must not mutate disk");
    assert.equal(compiled.comment, "#");
    assert.match(compiled.hash, /^[0-9a-f]{64}$/);
    assert.equal(compiled.content.includes("prefix_rule("), true);
    assert.equal(compiled.content.includes('decision = "allow"'), true);
    assert.equal(compiled.content.includes("/app/bin/relay.mjs"), true);
    assert.equal(compiled.content.includes("/app/live-board/board-cli.mjs"), true);
    assert.equal(compiled.content.includes("\\"), false, "no raw backslashes in Starlark paths");

    const embedded = insertBlock("# Existing user rule\n", compiled.content, { comment: "#" });
    const parsed = parseBlock(embedded.text, { comment: "#" });
    assert.equal(parsed.found, true);
    assert.equal(parsed.intact, true);
    assert.equal(parsed.declaredHash, compiled.hash);

    // Starlark escaping handles embedded quotes and backslashes cleanly.
    assert.equal(escapeStarlarkString('a\\"b'), 'a\\\\\\"b');
    assert.throws(() => escapeStarlarkString("bad\nline"), (err) => err?.code === "ERR_INVALID_PATH");
    assert.equal(fs.existsSync(path.join(root, ".codex")), false, "compiler never writes files");
  });

  it("enforces maxBytes, rejects unknown placeholders, missing files, and rule template path traversal", () => {
    const { root, env } = makeTempHome();

    assert.throws(
      () => renderTemplate("hello {{unknownKey}}", { configPath: "a", relayPath: "b", boardCliPath: "c" }),
      (err) => err?.code === "ERR_UNKNOWN_PLACEHOLDER",
    );
    assert.throws(
      () => renderTemplate("hello {{configPath}}", {}),
      (err) => err?.code === "ERR_MISSING_PLACEHOLDER_VALUE",
    );

    const codex = loadOrchestrators().find((entry) => entry.id === "codex");
    assert.throws(
      () =>
        compilePolicy({
          sourceRoot: REPO_ROOT,
          orchestrator: { ...codex, maxBytes: 120 },
          env,
        }),
      (err) => err?.code === "ERR_POLICY_TOO_LARGE",
    );

    assert.throws(
      () =>
        compileRuleBlock({
          sourceRoot: REPO_ROOT,
          orchestrator: codex,
          ruleBlock: { file: "{userHome}/.codex/rules/default.rules", template: "../../package.json", comment: "#" },
          env,
        }),
      (err) => err?.code === "ERR_INVALID_TEMPLATE_PATH",
    );

    const emptySource = path.join(root, "empty-src");
    fs.mkdirSync(emptySource, { recursive: true });
    assert.throws(
      () => compilePolicy({ sourceRoot: emptySource, orchestrator: codex, env }),
      (err) => err?.code === "ERR_MISSING_POLICY",
    );

    // Missing preamble is optional; master policy alone still compiles.
    writeFileAtomic(path.join(emptySource, "policy", "policy.md"), "Only master: {{configPath}}\n", { env });
    const withoutPreamble = compilePolicy({ sourceRoot: emptySource, orchestrator: codex, env });
    assert.equal(withoutPreamble.content.startsWith("Only master: "), true);
  });
});
