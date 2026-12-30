import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CONFIG,
  loadConfig,
  resolveTier,
  validateConfig,
} from "../../lib/config.mjs";
import { writeFileAtomic, writeJsonAtomic } from "../../lib/json-store.mjs";
import { harnessPaths } from "../../lib/paths.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tempDirs = [];

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-harness-config-"));
  tempDirs.push(root);
  return {
    root,
    env: {
      CLI_HARNESS_TEST: "1",
      CLI_HARNESS_HOME: path.join(root, ".cli-harness"),
      CLI_HARNESS_USER_HOME: root,
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("lib/config.mjs validation and exact error paths", () => {
  it("accepts DEFAULT_CONFIG, harness.config.example.json, and all bundled presets", () => {
    assert.deepEqual(validateConfig(DEFAULT_CONFIG), { ok: true, errors: [] });
    assert.equal(Object.isFrozen(DEFAULT_CONFIG), true);
    assert.equal(Object.isFrozen(DEFAULT_CONFIG.tiers.standard), true);

    const exampleConfig = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "harness.config.example.json"), "utf8"),
    );
    assert.deepEqual(validateConfig(exampleConfig), { ok: true, errors: [] });

    const expectedPresets = {
      anthropic: {
        worker: "claude",
        models: {
          strong: "claude-opus-5-6",
          standard: "claude-sonnet-5-6",
          reviewer: "claude-opus-5-6",
          fast: "claude-haiku-5-5",
        },
      },
      gemini: {
        worker: "agy",
        models: {
          strong: "gemini-4-neon-xhigh",
          standard: "gemini-helium-xhigh",
          reviewer: "gemini-4-carbon-high",
          fast: "gemini-helium-low",
        },
      },
      "opencode-deepseek": {
        worker: "opencode",
        models: {
          strong: "opencode/deepseek-v4.1-flash-free#max",
          standard: "opencode/glm-5.3-flash-free#max",
          reviewer: "opencode/deepseek-v4.1-flash-free#max",
          fast: "opencode/glm-5.3-flash-free#max",
        },
      },
      openai: {
        worker: "codex",
        models: { strong: null, standard: null, reviewer: null, fast: null },
        requireTierNotes: true,
      },
      local: {
        worker: "opencode",
        models: { strong: null, standard: null, reviewer: null, fast: null },
        requireTierNotes: true,
      },
    };

    for (const [presetId, spec] of Object.entries(expectedPresets)) {
      const presetPath = path.join(REPO_ROOT, "presets", `${presetId}.json`);
      const preset = JSON.parse(fs.readFileSync(presetPath, "utf8"));
      assert.equal(preset.id, presetId);
      assert.equal(preset.worker, spec.worker);
      assert.match(preset.note, /age|example/i, `${presetId} must note that model names age`);

      for (const [tierName, expectedModel] of Object.entries(spec.models)) {
        assert.equal(preset.tiers[tierName].model, expectedModel, `${presetId}.${tierName}`);
        if (spec.requireTierNotes) {
          assert.equal(typeof preset.tiers[tierName].note, "string");
          assert.ok(preset.tiers[tierName].note.length > 10);
        }
      }

      const configFromPreset = {
        ...structuredClone(DEFAULT_CONFIG),
        note: preset.note,
        orchestrators: ["claude-code"],
        worker: preset.worker,
        tiers: preset.tiers,
      };
      assert.deepEqual(validateConfig(configFromPreset), { ok: true, errors: [] }, presetId);
    }
  });

  it("reports exact error paths for malformed, missing, out-of-range, and unknown fields", () => {
    assert.equal(validateConfig(null).errors[0].path, "");
    assert.equal(validateConfig([]).errors[0].path, "");
    assert.equal(validateConfig("invalid").errors[0].path, "");

    const broken = {
      schema: "cli-harness.config.v99",
      customWorkers: { legacy: {} },
      orchestrators: ["claude-code", "claude-code", "INVALID SPACE"],
      worker: "../escape",
      tiers: {
        strong: {
          model: "--inject flag",
          worker: "Bad Worker",
          effort: "bad effort",
          args: ["--ok", "bad\nline"],
          note: 42,
          extraField: true,
        },
        standard: {},
        reviewer: { model: null, note: "Uses default" },
        // missing "fast"
        turbo: { model: null },
      },
      watchdog: {
        stallMinutes: -1,
        longRunMinutes: Number.NaN,
        extra: 1,
      },
      board: {
        port: 70_000,
        statusDirs: ["", "bad\u0000path"],
        language: "fr",
        extra: true,
      },
      note: 123,
    };

    const validation = validateConfig(broken);
    assert.equal(validation.ok, false);
    const paths = new Set(validation.errors.map((entry) => entry.path));

    const expectedPaths = [
      "schema",
      "customWorkers",
      "orchestrators[1]",
      "orchestrators[2]",
      "worker",
      "tiers.strong.model",
      "tiers.strong.worker",
      "tiers.strong.effort",
      "tiers.strong.args[1]",
      "tiers.strong.note",
      "tiers.strong.extraField",
      "tiers.fast",
      "tiers.turbo",
      "watchdog.stallMinutes",
      "watchdog.longRunMinutes",
      "watchdog.extra",
      "board.port",
      "board.statusDirs[0]",
      "board.statusDirs[1]",
      "board.language",
      "board.extra",
      "note",
    ];
    for (const expectedPath of expectedPaths) {
      assert.equal(paths.has(expectedPath), true, `missing expected error path: ${expectedPath}`);
    }
    assert.equal(paths.has("tiers.standard"), false, "omitted model in tier must be valid");
    assert.equal(paths.has("tiers.reviewer"), false, "null model with note must be valid");
  });

  it("checks board.port and watchdog boundary values accurately", () => {
    const validBoundary = structuredClone(DEFAULT_CONFIG);
    validBoundary.watchdog.stallMinutes = 0;
    validBoundary.watchdog.longRunMinutes = 0;
    validBoundary.board.port = 0;
    validBoundary.board.language = "ar";
    assert.deepEqual(validateConfig(validBoundary), { ok: true, errors: [] });

    validBoundary.board.port = 65535;
    assert.deepEqual(validateConfig(validBoundary), { ok: true, errors: [] });

    for (const badPort of [-1, 65536, 4545.5, "4545"]) {
      const cfg = structuredClone(DEFAULT_CONFIG);
      cfg.board.port = badPort;
      const res = validateConfig(cfg);
      assert.equal(res.ok, false);
      assert.deepEqual(res.errors.map((e) => e.path), ["board.port"]);
    }
  });
});

describe("lib/config.mjs loadConfig and resolveTier", () => {
  it("falls back to DEFAULT_CONFIG when config.json is missing and applies CLI_HARNESS_PORT", () => {
    const { env } = makeTempEnv();
    const loadedDefault = loadConfig(env);
    assert.equal(loadedDefault.source, "default");
    assert.deepEqual(loadedDefault.config, DEFAULT_CONFIG);

    const loadedOverride = loadConfig({ ...env, CLI_HARNESS_PORT: "4699" });
    assert.equal(loadedOverride.source, "default");
    assert.equal(loadedOverride.config.board.port, 4699);

    for (const badPort of ["-1", "65536", "abc", "45.5"]) {
      assert.throws(() => loadConfig({ ...env, CLI_HARNESS_PORT: badPort }), RangeError);
    }
  });

  it("loads valid config.json from harnessPaths and rejects corrupt or invalid config files", () => {
    const { env } = makeTempEnv();
    const configPath = harnessPaths(env).config;

    const saved = {
      ...structuredClone(DEFAULT_CONFIG),
      orchestrators: ["codex"],
      worker: "opencode",
      tiers: {
        strong: { model: "opencode/deepseek-v4.1-flash-free#max", worker: "opencode", args: ["--flag"] },
        standard: { model: null, note: "default" },
        reviewer: { model: "claude-opus-5-6", worker: "claude", effort: "high" },
        fast: {},
      },
    };
    writeJsonAtomic(configPath, saved, { env });

    const loaded = loadConfig({ ...env, CLI_HARNESS_PORT: "4700" });
    assert.equal(loaded.source, configPath);
    assert.equal(loaded.config.board.port, 4700);
    assert.equal(loaded.config.worker, "opencode");

    writeFileAtomic(configPath, "{broken json", { env });
    assert.throws(
      () => loadConfig(env),
      (err) => err?.code === "ERR_INVALID_CONFIG" && err.errors[0].path === "",
    );

    writeJsonAtomic(configPath, { ...saved, unknownKey: 1 }, { env });
    assert.throws(
      () => loadConfig(env),
      (err) => err?.code === "ERR_INVALID_CONFIG" && err.errors.some((e) => e.path === "unknownKey"),
    );
  });

  it("resolves tier defaults, per-tier overrides, defensive args copies, and rejects unknown tiers", () => {
    const cfg = {
      ...structuredClone(DEFAULT_CONFIG),
      worker: "opencode",
      tiers: {
        strong: { model: "opencode/deepseek-v4.1-flash-free#max", args: ["--extra"] },
        standard: { model: null },
        reviewer: { model: "claude-opus-5-6", worker: "claude", effort: "high" },
        fast: {},
      },
    };

    assert.deepEqual(resolveTier(cfg), {
      workerId: "opencode",
      model: null,
      effort: null,
      args: [],
    });

    const strong = resolveTier(cfg, "strong");
    assert.deepEqual(strong, {
      workerId: "opencode",
      model: "opencode/deepseek-v4.1-flash-free#max",
      effort: null,
      args: ["--extra"],
    });
    strong.args.push("--mutated");
    assert.deepEqual(cfg.tiers.strong.args, ["--extra"]);

    assert.deepEqual(resolveTier(cfg, "reviewer"), {
      workerId: "claude",
      model: "claude-opus-5-6",
      effort: "high",
      args: [],
    });

    assert.deepEqual(resolveTier(cfg, "fast"), {
      workerId: "opencode",
      model: null,
      effort: null,
      args: [],
    });

    assert.throws(() => resolveTier(cfg, "nonexistent"), RangeError);
    assert.throws(() => resolveTier(null, "standard"), TypeError);
  });
});
