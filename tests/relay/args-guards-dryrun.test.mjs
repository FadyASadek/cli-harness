import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { harnessPaths } from "../../lib/paths.mjs";
import {
  createRelaySandbox,
  listRunFiles,
  makeMockDriver,
  makeTestConfig,
  runRelaySync,
} from "./helpers/relay-fixture.mjs";

const sandboxes = [];

function createPreparedSandbox(configOverrides = {}) {
  const sb = createRelaySandbox("relay-m1-");
  sandboxes.push(sb);
  sb.installDriver(makeMockDriver());
  sb.installDriver(
    makeMockDriver({
      id: "mock-alt",
      displayName: "Mock Alt Worker",
      modes: { write: ["--alt-write"], readOnly: null },
      resumeArgs: null,
      effortArgs: null,
    }),
  );
  sb.writeConfig(makeTestConfig(configOverrides));
  const briefPath = sb.writeBrief("Add checkout validation to acme-shop.\n");
  return { sb, briefPath };
}

afterEach(async () => {
  while (sandboxes.length > 0) {
    await sandboxes.pop().cleanup();
  }
});

describe("relay CLI --help and argument validation", () => {
  it("documents every supported flag and exit code on --help without writing to runs/", () => {
    const { sb } = createPreparedSandbox();
    const res = runRelaySync(["--help"], sb.env);
    assert.equal(res.status, 0, res.stderr);
    for (const token of [
      "--brief",
      "--cd",
      "--tier",
      "--model",
      "--worker",
      "--out-dir",
      "--read-only",
      "--resume",
      "--stall-min",
      "--timeout",
      "--title",
      "--title-ar",
      "--allow-nested",
      "--dry-run",
      "never commits",
      "0",
      "1",
      "2",
      "3",
      "4",
    ]) {
      assert.equal(res.stdout.includes(token), true, `--help must document ${token}`);
    }
    assert.deepEqual(listRunFiles(sb.env), []);
  });

  it("refuses invalid flags, values, durations, paths, and briefs with exit 2 while leaving runs/ unchanged", () => {
    const { sb, briefPath } = createPreparedSandbox();
    const emptyBrief = sb.writeBrief("   \n\t ", "empty.txt");
    const fileAsDir = path.join(sb.root, "not-a-dir.txt");
    fs.writeFileSync(fileAsDir, "file", "utf8");

    const cases = [
      { label: "unknown flag", args: ["--brief", briefPath, "--unknown-flag"], match: /unknown option/i },
      { label: "missing flag value", args: ["--brief"], match: /requires a value/i },
      { label: "empty value", args: ["--brief", briefPath, "--model", ""], match: /non-empty value/i },
      { label: "option where a value belongs", args: ["--brief", briefPath, "--title", "--dry-run"], match: /--title requires a value/i },
      { label: "out-dir equal to the working directory", args: ["--brief", briefPath, "--out-dir", sb.workDir], match: /--out-dir must not be/i },
      { label: "out-dir above the working directory", args: ["--brief", briefPath, "--out-dir", sb.root], match: /--out-dir must not be/i },
      { label: "control char in title", args: ["--brief", briefPath, "--title", "bad\u0007title"], match: /control characters/i },
      { label: "negative stall-min", args: ["--brief", briefPath, "--stall-min", "-1"], match: /--stall-min/i },
      { label: "non-numeric stall-min", args: ["--brief", briefPath, "--stall-min", "20m"], match: /--stall-min/i },
      { label: "scientific stall-min", args: ["--brief", briefPath, "--stall-min", "1e2"], match: /--stall-min/i },
      { label: "zero timeout", args: ["--brief", briefPath, "--timeout", "0s"], match: /--timeout/i },
      { label: "malformed timeout", args: ["--brief", briefPath, "--timeout", "15x"], match: /--timeout/i },
      { label: "missing cd dir", args: ["--brief", briefPath, "--cd", path.join(sb.root, "missing-dir")], match: /working directory/i },
      { label: "file passed as cd", args: ["--brief", briefPath, "--cd", fileAsDir], match: /not a directory/i },
      { label: "missing brief file", args: ["--brief", path.join(sb.root, "missing.txt")], match: /brief file not found/i },
      { label: "directory passed as brief", args: ["--brief", sb.workDir], match: /not a regular file/i },
      { label: "empty brief file", args: ["--brief", emptyBrief], match: /empty brief/i },
      { label: "unknown tier", args: ["--brief", briefPath, "--tier", "nonexistent"], match: /unknown tier/i },
      { label: "invalid model token", args: ["--brief", briefPath, "--model", "bad model!"], match: /invalid model/i },
      { label: "invalid resume token", args: ["--brief", briefPath, "--resume", "../bad"], match: /invalid sessionId/i },
      { label: "read-only unsupported by driver", args: ["--brief", briefPath, "--worker", "mock-alt", "--read-only"], match: /read-only/i },
      { label: "resume unsupported by driver", args: ["--brief", briefPath, "--worker", "mock-alt", "--resume", "ses_1"], match: /does not support sessionId/i },
      { label: "unknown driver", args: ["--brief", briefPath, "--worker", "no-such-worker"], match: /not found/i },
    ];

    for (const tc of cases) {
      const res = runRelaySync(["--dry-run", "--cd", sb.workDir, ...tc.args], sb.env);
      assert.equal(res.status, 2, `${tc.label}: expected exit 2, got ${res.status} (${res.stderr})`);
      assert.match(res.stderr, tc.match, tc.label);
    }

    assert.deepEqual(listRunFiles(sb.env), [], "no refusal may touch runs/");
    assert.equal(fs.existsSync(sb.outDir), false);
  });

  it("refuses unconfigured worker with exit 2 naming config.json and --worker, and rejects corrupt config.json", () => {
    const sb = createRelaySandbox("relay-no-worker-");
    sandboxes.push(sb);
    const briefPath = sb.writeBrief("Check config errors.\n");

    const noWorker = runRelaySync(["--dry-run", "--brief", briefPath, "--cd", sb.workDir], sb.env);
    assert.equal(noWorker.status, 2);
    assert.match(noWorker.stderr, /config\.json/);
    assert.match(noWorker.stderr, /--worker/);
    assert.deepEqual(listRunFiles(sb.env), []);

    fs.writeFileSync(harnessPaths(sb.env).config, "{broken json", "utf8");
    const corrupt = runRelaySync(["--dry-run", "--brief", briefPath, "--cd", sb.workDir], sb.env);
    assert.equal(corrupt.status, 2);
    assert.match(corrupt.stderr, /Invalid JSON/i);
    assert.deepEqual(listRunFiles(sb.env), []);
  });
});

describe("relay pre-run guards (Codex sandbox and nested worker)", () => {
  it("allows CODEX_SANDBOX_NETWORK_DISABLED=1 when harness home is writable, and refuses exit 2 when unwritable", () => {
    const { sb, briefPath } = createPreparedSandbox();

    const writableEnv = { ...sb.env, CODEX_SANDBOX_NETWORK_DISABLED: "1" };
    const allowed = runRelaySync(
      ["--dry-run", "--brief", briefPath, "--cd", sb.workDir],
      writableEnv,
    );
    assert.equal(allowed.status, 0, allowed.stderr);
    const probeLeftovers = fs
      .readdirSync(sb.harnessHomeDir)
      .filter((name) => name.includes("probe"));
    assert.deepEqual(probeLeftovers, [], "sandbox probe file must be removed");

    // Block harnessHome with a regular file so it is unwritable on all platforms.
    const blockedHome = path.join(sb.root, "blocked-home-file");
    fs.writeFileSync(blockedHome, "not-a-dir", "utf8");
    const blockedEnv = {
      ...sb.env,
      CLI_HARNESS_HOME: blockedHome,
      CODEX_SANDBOX_NETWORK_DISABLED: "1",
    };
    const refused = runRelaySync(
      ["--dry-run", "--brief", briefPath, "--cd", sb.workDir],
      blockedEnv,
    );
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /outside the sandbox/i);

    // Missing parent for harnessHome also counts as unwritable under Codex sandbox.
    const missingParentEnv = {
      ...sb.env,
      CLI_HARNESS_HOME: path.join(sb.root, "does-not-exist", ".cli-harness"),
      CODEX_SANDBOX_NETWORK_DISABLED: "true",
    };
    const refusedMissing = runRelaySync(
      ["--dry-run", "--brief", briefPath, "--cd", sb.workDir],
      missingParentEnv,
    );
    assert.equal(refusedMissing.status, 2);
    assert.match(refusedMissing.stderr, /outside the sandbox/i);
    assert.deepEqual(listRunFiles(sb.env), []);
  });

  it("blocks nested dispatch for CLI_HARNESS_WORKER=1 and codex_exec rollout unless --allow-nested is given", () => {
    const { sb, briefPath } = createPreparedSandbox();

    const envWorker = { ...sb.env, CLI_HARNESS_WORKER: "1" };
    const blockedEnv = runRelaySync(["--dry-run", "--brief", briefPath, "--cd", sb.workDir], envWorker);
    assert.equal(blockedEnv.status, 2);
    assert.match(blockedEnv.stderr, /--allow-nested/);
    assert.deepEqual(listRunFiles(sb.env), []);

    const allowedEnv = runRelaySync(
      ["--dry-run", "--brief", briefPath, "--cd", sb.workDir, "--allow-nested"],
      envWorker,
    );
    assert.equal(allowedEnv.status, 0, allowedEnv.stderr);

    const rolloutDir = path.join(sb.userHomeDir, ".codex", "sessions", "2026", "12", "30");
    fs.mkdirSync(rolloutDir, { recursive: true });
    fs.writeFileSync(
      path.join(rolloutDir, "rollout-demo-thread-nested.jsonl"),
      `${JSON.stringify({ type: "session_meta", payload: { originator: "codex_exec" } })}\n`,
      "utf8",
    );
    const codexExecEnv = { ...sb.env, CODEX_THREAD_ID: "thread-nested" };

    const blockedRollout = runRelaySync(
      ["--dry-run", "--brief", briefPath, "--cd", sb.workDir],
      codexExecEnv,
    );
    assert.equal(blockedRollout.status, 2);
    assert.match(blockedRollout.stderr, /--allow-nested/);
    assert.deepEqual(listRunFiles(sb.env), []);

    const allowedRollout = runRelaySync(
      ["--dry-run", "--brief", briefPath, "--cd", sb.workDir, "--allow-nested"],
      codexExecEnv,
    );
    assert.equal(allowedRollout.status, 0, allowedRollout.stderr);
  });
});

describe("relay tier/model/worker overrides and --dry-run", () => {
  it("resolves --model and --worker overrides accurately, prints notice, and writes nothing on --dry-run", () => {
    const { sb, briefPath } = createPreparedSandbox({
      tiers: {
        strong: { model: "acme/strong-1", effort: "high", args: ["--strong-only"] },
        standard: { model: "acme/standard-1", effort: "medium", args: ["--std-only"] },
        reviewer: { model: "acme/reviewer-1" },
        fast: { model: "acme/fast-1" },
      },
    });

    // 1. Default tier (standard) + --model override keeps tier args & effort.
    const modelOverride = runRelaySync(
      [
        "--dry-run",
        "--brief",
        briefPath,
        "--cd",
        sb.workDir,
        "--model",
        "acme/custom-2",
        "--stall-min",
        "0.05",
        "--timeout",
        "2m",
        "--title",
        "Review billing",
        "--title-ar",
        "مراجعة الفواتير",
      ],
      { ...sb.env, CLAUDE_CODE_SESSION_ID: "cl-sess-42" },
    );
    assert.equal(modelOverride.status, 0, modelOverride.stderr);
    assert.equal(modelOverride.stderr.trim(), "");
    const plan1 = JSON.parse(modelOverride.stdout);
    assert.equal(plan1.schema, "cli-harness.dry-run.v1");
    assert.equal(plan1.dryRun, true);
    assert.equal(plan1.workerId, "mock-text");
    assert.equal(plan1.tier, "standard");
    assert.equal(plan1.model, "acme/custom-2");
    assert.equal(plan1.effort, "medium");
    assert.equal(plan1.stallMinutes, 0.05);
    assert.equal(plan1.hardTimeoutMs, 120_000);
    assert.equal(plan1.titleEn, "Review billing");
    assert.equal(plan1.titleAr, "مراجعة الفواتير");
    assert.equal(plan1.orchestrator, "claude-code");
    assert.equal(plan1.orchestratorSessionId, "cl-sess-42");
    assert.equal(plan1.command.args.includes("--std-only"), true);
    assert.equal(plan1.command.args.includes("acme/custom-2"), true);
    assert.equal("env" in plan1.command, false, "dry-run must not dump full process.env");

    // 2. --worker overrides tier worker -> drops tier model, effort, and args and prints a notice.
    const workerOverride = runRelaySync(
      ["--dry-run", "--brief", briefPath, "--cd", sb.workDir, "--tier", "strong", "--worker", "mock-alt"],
      sb.env,
    );
    assert.equal(workerOverride.status, 0, workerOverride.stderr);
    assert.match(workerOverride.stderr, /overrides tier "strong" worker/i);
    const plan2 = JSON.parse(workerOverride.stdout);
    assert.equal(plan2.workerId, "mock-alt");
    assert.equal(plan2.model, null);
    assert.equal(plan2.effort, null);
    assert.equal(plan2.command.args.includes("--strong-only"), false);
    assert.equal(plan2.command.args.includes("acme/strong-1"), false);

    // 3. --worker + --model -> keeps explicit --model while still ignoring tier args & printing notice.
    const workerAndModel = runRelaySync(
      [
        "--dry-run",
        "--cd",
        sb.workDir,
        "--tier",
        "strong",
        "--worker",
        "mock-alt",
        "--model",
        "alt/model-9",
      ],
      sb.env,
      { input: "Brief piped on stdin\n" },
    );
    assert.equal(workerAndModel.status, 0, workerAndModel.stderr);
    assert.match(workerAndModel.stderr, /overrides tier "strong" worker/i);
    const plan3 = JSON.parse(workerAndModel.stdout);
    assert.equal(plan3.workerId, "mock-alt");
    assert.equal(plan3.model, "alt/model-9");
    assert.equal(plan3.command.args.includes("--strong-only"), false);
    assert.equal(plan3.command.args.includes("alt/model-9"), true);

    // 4. --worker matching the tier's worker preserves tier model, effort, and args without a notice.
    const sameWorker = runRelaySync(
      ["--dry-run", "--brief", briefPath, "--cd", sb.workDir, "--worker", "mock-text", "--stall-min", "0"],
      sb.env,
    );
    assert.equal(sameWorker.status, 0, sameWorker.stderr);
    assert.equal(sameWorker.stderr.trim(), "");
    const planSame = JSON.parse(sameWorker.stdout);
    assert.equal(planSame.model, "acme/standard-1");
    assert.equal(planSame.effort, "medium");
    assert.equal(planSame.stallMinutes, 0);
    assert.equal(planSame.command.args.includes("--std-only"), true);

    // 5. Arg-prompt exceeding 30,000 characters is refused with exit 2 and leaves runs/ untouched.
    sb.installDriver(
      makeMockDriver({
        id: "mock-arg",
        prompt: { via: "arg", args: ["--print={prompt}"] },
        env: { ACME_TOKEN: "driver-secret-value" },
      }),
    );
    const withEnv = runRelaySync(["--dry-run", "--brief", briefPath, "--cd", sb.workDir, "--worker", "mock-arg"], sb.env);
    assert.deepEqual(JSON.parse(withEnv.stdout).command.driverEnvNames, ["ACME_TOKEN"]);
    assert.equal(withEnv.stdout.includes("driver-secret-value"), false);
    const hugeBrief = sb.writeBrief("a".repeat(30_001), "huge.txt");
    const overLimit = runRelaySync(
      ["--dry-run", "--brief", hugeBrief, "--cd", sb.workDir, "--worker", "mock-arg"],
      sb.env,
    );
    assert.equal(overLimit.status, 2);
    assert.match(overLimit.stderr, /30000/);

    // 6. Missing worker binary on --dry-run exits 4 without writing anything.
    sb.installDriver(
      makeMockDriver({
        id: "mock-missing",
        command: "definitely-not-an-installed-binary-xyz",
      }),
    );
    const missingBin = runRelaySync(
      ["--dry-run", "--brief", briefPath, "--cd", sb.workDir, "--worker", "mock-missing"],
      sb.env,
    );
    assert.equal(missingBin.status, 4, missingBin.stderr);
    assert.match(missingBin.stderr, /not found/i);

    // Zero writes from any dry-run invocation.
    assert.deepEqual(listRunFiles(sb.env), []);
    assert.equal(fs.existsSync(sb.outDir), false);
  });
});
