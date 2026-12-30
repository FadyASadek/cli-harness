import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { writeFileAtomic, writeJsonAtomic } from "../../lib/json-store.mjs";
import { harnessPaths } from "../../lib/paths.mjs";
import {
  buildInvocation,
  listDrivers,
  loadDriver,
  resolveCommand,
  validateDriver,
} from "../../lib/worker-driver.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MOCK_WORKER_PATH = path.join(REPO_ROOT, "tests", "fixtures", "mock-worker.mjs");
const tempDirs = [];

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-harness-driver-"));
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

describe("lib/worker-driver.mjs bundled drivers, custom loading, and validation", () => {
  it("loads and validates all bundled drivers and custom.example.json without permission-bypass flags", () => {
    const { env } = makeTempEnv();
    const drivers = listDrivers(env);
    assert.deepEqual(
      drivers.map((driver) => driver.id),
      ["agy", "claude", "codex", "opencode"],
    );

    const bypassFlags = [
      "--dangerously-skip-permissions",
      "--dangerously-bypass-approvals-and-sandbox",
      "--yolo",
    ];
    for (const driver of drivers) {
      assert.deepEqual(validateDriver(driver), { ok: true, errors: [] }, driver.id);
      assert.deepEqual(loadDriver(driver.id, env), driver);
      const serialized = JSON.stringify(driver);
      for (const forbidden of bypassFlags) {
        assert.equal(serialized.includes(forbidden), false, `${driver.id} must not include ${forbidden}`);
      }
    }

    const exampleDriver = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "workers", "custom.example.json"), "utf8"),
    );
    assert.deepEqual(validateDriver(exampleDriver), { ok: true, errors: [] });
  });

  it("loads custom drivers from harnessHome/workers, overrides bundled IDs, and rejects invalid/traversal IDs", () => {
    const { env } = makeTempEnv();
    const workersDir = harnessPaths(env).workers;

    const custom = {
      ...loadDriver("claude", env),
      id: "acme-worker",
      displayName: "Acme Worker",
      command: MOCK_WORKER_PATH,
    };
    writeJsonAtomic(path.join(workersDir, "acme-worker.json"), custom, { env });
    writeFileAtomic(path.join(workersDir, "broken.json"), "{not-json", { env });

    const listedIds = listDrivers(env).map((driver) => driver.id);
    assert.equal(listedIds.includes("acme-worker"), true);
    assert.equal(loadDriver("acme-worker", env).displayName, "Acme Worker");

    assert.throws(() => loadDriver("broken", env), (err) => err?.code === "ERR_INVALID_DRIVER");
    assert.throws(() => loadDriver("missing-worker", env), (err) => err?.code === "ERR_DRIVER_NOT_FOUND");
    assert.throws(() => loadDriver("../escape", env), (err) => err?.code === "ERR_INVALID_DRIVER_ID");

    const mismatched = { ...custom, id: "different-id" };
    writeJsonAtomic(path.join(workersDir, "mismatched.json"), mismatched, { env });
    assert.throws(
      () => loadDriver("mismatched", env),
      (err) => err?.code === "ERR_INVALID_DRIVER" && err.errors[0].path === "id",
    );
  });

  it("lists drivers from an alternate bundled directory merged with harnessHome/workers", () => {
    const { root, env } = makeTempEnv();
    const workersDir = harnessPaths(env).workers;
    const altBundled = path.join(root, "alt-bundled-workers");
    const baseDriver = loadDriver("claude", env);

    writeJsonAtomic(
      path.join(altBundled, "demo-cli.json"),
      { ...baseDriver, id: "demo-cli", displayName: "Demo CLI", command: MOCK_WORKER_PATH },
      { env },
    );
    writeJsonAtomic(
      path.join(workersDir, "acme-worker.json"),
      { ...baseDriver, id: "acme-worker", displayName: "Acme Worker", command: MOCK_WORKER_PATH },
      { env },
    );

    const listed = listDrivers(env, { bundledDir: altBundled });
    assert.deepEqual(listed.map((driver) => driver.id), ["acme-worker", "demo-cli"]);
  });

  it("reports exact error paths for malformed drivers, unknown placeholders, invalid regexes, and prompt.via mismatches", () => {
    assert.equal(validateDriver(null).errors[0].path, "");

    const malformed = {
      schema: "cli-harness.worker.v9",
      unknownRoot: true,
      id: "BAD ID",
      displayName: "bad\nname",
      command: "",
      versionArgs: ["--ok", "bad\u0000"],
      baseArgs: ["run", "--bad", "{notReal}", "{prompt}"],
      modelArgs: ["--model", "{unknown}"],
      effortArgs: "not-array",
      modes: { write: ["--edit"], readOnly: ["--plan", "{}"], extra: 1 },
      freshArgs: [],
      resumeArgs: null,
      logArgs: null,
      lastMessageArgs: null,
      prompt: { via: "stdin", args: ["{prompt}"], extra: true },
      env: { "123BAD": "ok", GOOD: "has\u0000nul" },
      activity: { ignoreLogPatterns: ["[unclosed"], extra: 1 },
      output: {
        format: "xml",
        messages: [{ path: "", where: { bad: {} }, extra: 1 }],
        messageJoin: "first",
        sessionId: { from: "network", pattern: "[bad" },
        failure: [
          { stream: "none", status: "unknown", reason: "", pattern: "(" },
          { stream: "stderr", status: "failed", reason: "x", pattern: "x", where: { type: "error" } },
        ],
        extra: 1,
      },
    };

    const res = validateDriver(malformed);
    assert.equal(res.ok, false);
    const paths = new Set(res.errors.map((entry) => entry.path));

    const expectedPaths = [
      "schema",
      "unknownRoot",
      "id",
      "displayName",
      "command",
      "versionArgs[1]",
      "baseArgs[2]",
      "baseArgs[3]",
      "modelArgs[1]",
      "effortArgs",
      "modes.readOnly[1]",
      "modes.extra",
      "prompt.args[0]",
      "prompt.extra",
      "env.123BAD",
      "env.GOOD",
      "activity.ignoreLogPatterns[0]",
      "activity.extra",
      "output.format",
      "output.messages[0].path",
      "output.messages[0].where.bad",
      "output.messages[0].extra",
      "output.messageJoin",
      "output.sessionId.from",
      "output.sessionId.pattern",
      "output.failure[0].stream",
      "output.failure[0].status",
      "output.failure[0].reason",
      "output.failure[0].pattern",
      "output.failure[1]",
      "output.failure[1].where",
      "output.extra",
    ];
    for (const expectedPath of expectedPaths) {
      assert.equal(paths.has(expectedPath), true, `missing expected error path: ${expectedPath}`);
    }

    const argViaWithoutPrompt = {
      ...loadDriver("agy"),
      prompt: { via: "arg", args: ["--flag-only"] },
    };
    const missingPromptRes = validateDriver(argViaWithoutPrompt);
    assert.equal(missingPromptRes.ok, false);
    assert.equal(missingPromptRes.errors.some((e) => e.path === "prompt.args"), true);
  });
});

describe("lib/worker-driver.mjs command resolution and .cmd shim parsing", () => {
  it("parses modern npm, legacy npm IF-EXIST, and direct-exe .cmd shims in directories with spaces and special chars", () => {
    const { root, env } = makeTempEnv();
    const spacedDir = path.join(root, "Program Files (x86)", "Acme & Demo Tools");
    const targetDir = path.join(spacedDir, "node_modules", "@acme", "demo cli", "bin");
    fs.mkdirSync(targetDir, { recursive: true });

    const scriptPath = path.join(targetDir, "mock cli.mjs");
    fs.copyFileSync(MOCK_WORKER_PATH, scriptPath);

    // 1. Modern npm cmd-shim with endLocal boilerplate and spaces.
    const modernShim = path.join(spacedDir, "modern-tool.cmd");
    writeFileAtomic(
      modernShim,
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@acme\\demo cli\\bin\\mock cli.mjs" %*',
      ].join("\r\n"),
      { env },
    );

    const resolvedModern = resolveCommand(modernShim, env);
    assert.equal(resolvedModern.file, process.execPath);
    assert.deepEqual(resolvedModern.args, [scriptPath]);

    // 2. Legacy npm v6 two-branch @IF EXIST shim without extra slash after %~dp0.
    const legacyShim = path.join(spacedDir, "legacy-tool.cmd");
    writeFileAtomic(
      legacyShim,
      [
        '@IF EXIST "%~dp0node.exe" (',
        '  "%~dp0node.exe"  "%~dp0node_modules\\@acme\\demo cli\\bin\\mock cli.mjs" %*',
        ") ELSE (",
        "  @SETLOCAL",
        "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
        '  node  "%~dp0node_modules\\@acme\\demo cli\\bin\\mock cli.mjs" %*',
        ")",
      ].join("\r\n"),
      { env },
    );
    const resolvedLegacy = resolveCommand(legacyShim, env);
    assert.equal(resolvedLegacy.file, process.execPath);
    assert.deepEqual(resolvedLegacy.args, [scriptPath]);

    // 2b. PATH lookup finds .cmd shim inside quoted spaced directory.
    const pathLookupName = process.platform === "win32" ? "modern-tool" : "modern-tool.cmd";
    const pathResolved = resolveCommand(pathLookupName, {
      ...env,
      Path: `"${spacedDir}"`,
      PATH: `"${spacedDir}"`,
      PATHEXT: ".EXE;.CMD",
    });
    assert.equal(pathResolved.file, process.execPath);
    assert.deepEqual(pathResolved.args, [scriptPath]);

    // 3. Direct executable wrapper shim with fixed arguments containing spaces.
    const fakeBin = path.join(spacedDir, "bin", "worker bin.exe");
    writeFileAtomic(fakeBin, "placeholder-binary", { env });
    const exeShim = path.join(spacedDir, "direct-exe.cmd");
    writeFileAtomic(
      exeShim,
      ['@echo off', '"%~dp0\\bin\\worker bin.exe" --workspace "acme shop" %*'].join("\r\n"),
      { env },
    );
    const resolvedExe = resolveCommand(exeShim, env);
    assert.equal(resolvedExe.file, fakeBin);
    assert.deepEqual(resolvedExe.args, ["--workspace", "acme shop"]);

    // 4. Spawn modern shim target with hostile shell metacharacters (never touches cmd.exe).
    const hostilePrompt = 'hello & calc.exe | whoami > pwn.txt %PATH% ^caret "quoted" $HOME\nline2';
    const argDriver = {
      ...loadDriver("agy", env),
      id: "mock-arg",
      command: modernShim,
    };
    const inv = buildInvocation(argDriver, {
      mode: "readOnly",
      model: "gemini-4-neon-xhigh",
      cwd: spacedDir,
      logFile: path.join(spacedDir, "worker.log"),
      prompt: hostilePrompt,
      runId: "run-hostile-1",
      env: { ...env, MOCK_WORKER_ECHO_INVOCATION: "1" },
    });
    assert.equal(inv.file, process.execPath);
    assert.equal(inv.stdin, null);
    assert.equal(inv.env.CLI_HARNESS_WORKER, "1");
    assert.equal(inv.env.CLI_HARNESS_RUN_ID, "run-hostile-1");

    const spawned = spawnSync(inv.file, inv.args, {
      encoding: "utf8",
      env: inv.env,
      windowsHide: true,
    });
    assert.equal(spawned.status, 0, spawned.stderr);
    const echoed = JSON.parse(spawned.stdout.trim());
    assert.equal(echoed.promptArg, hostilePrompt);
    assert.equal(echoed.workerEnv, "1");
    assert.equal(echoed.runId, "run-hostile-1");
    assert.equal(fs.existsSync(path.join(process.cwd(), "pwn.txt")), false);
  });

  it("refuses unparsable, cyclic, shell-targeting, and metacharacter-bearing .cmd shims and direct cmd.exe", () => {
    const { root, env } = makeTempEnv();
    const targetJs = path.join(root, "real.mjs");
    writeFileAtomic(targetJs, "console.log('ok');\n", { env });

    const hostileShims = [
      ["chained-operator.cmd", `@echo off\r\nnode "%dp0%\\real.mjs" %* & calc.exe`],
      ["pipe-operator.cmd", `@echo off\r\nnode "%dp0%\\real.mjs" %* | findstr ok`],
      ["redirect.cmd", `@echo off\r\nnode "%dp0%\\real.mjs" %* > out.txt`],
      ["unknown-var.cmd", `@echo off\r\n"%COMSPEC%" /c echo %*`],
      ["missing-star.cmd", `@echo off\r\nnode "%~dp0\\real.mjs" %1 %2`],
      ["unbalanced-quote.cmd", `@echo off\r\nnode "%~dp0\\real.mjs %*`],
      ["targets-cmd.cmd", `@echo off\r\ncmd.exe /c echo %*`],
      ["targets-powershell.cmd", `@echo off\r\npowershell.exe -Command echo %*`],
      ["missing-target.cmd", `@echo off\r\nnode "%~dp0\\does-not-exist.js" %*`],
      ["two-commands.cmd", `@echo off\r\necho hi\r\nnode "%~dp0\\real.mjs" %*`],
      [
        "conflicting-if.cmd",
        `@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\real.mjs" --a %*\r\n) ELSE (\r\n  node "%~dp0\\real.mjs" --b %*\r\n)`,
      ],
      ["empty.cmd", "@echo off\r\nREM nothing here"],
    ];

    for (const [name, content] of hostileShims) {
      const shimPath = path.join(root, name);
      writeFileAtomic(shimPath, content, { env });
      assert.throws(
        () => resolveCommand(shimPath, env),
        (err) => err?.code === "ERR_UNPARSABLE_SHIM",
        `must refuse hostile shim: ${name}`,
      );
    }

    // Cyclic shim reference must fail safely without infinite recursion.
    const cycleA = path.join(root, "cycle-a.cmd");
    const cycleB = path.join(root, "cycle-b.cmd");
    writeFileAtomic(cycleA, '@echo off\r\n"%~dp0\\cycle-b.cmd" %*', { env });
    writeFileAtomic(cycleB, '@echo off\r\n"%~dp0\\cycle-a.cmd" %*', { env });
    assert.throws(() => resolveCommand(cycleA, env), (err) => err?.code === "ERR_UNPARSABLE_SHIM");

    // Direct cmd.exe and missing commands are refused.
    for (const shellName of ["cmd", "cmd.exe", "CMD.EXE", "powershell.exe"]) {
      assert.throws(() => resolveCommand(shellName, env), (err) => err?.code === "ERR_DISALLOWED_SHELL");
    }
    assert.throws(
      () => resolveCommand("definitely-not-on-path-cli-harness", { PATH: root }),
      (err) => err?.code === "ENOENT",
    );
  });
});

describe("lib/worker-driver.mjs buildInvocation ordering and refusals", () => {
  it("builds exact argument ordering for codex, opencode, claude, and agy (fresh and resume)", () => {
    const { root, env } = makeTempEnv();

    const codexDriver = { ...loadDriver("codex", env), command: MOCK_WORKER_PATH };
    const codexFresh = buildInvocation(codexDriver, {
      mode: "write",
      model: "demo-model-1",
      lastMessageFile: path.join(root, "last.txt"),
      tierArgs: ["--tier-flag"],
      prompt: "build feature",
      env,
    });
    assert.deepEqual(codexFresh.args, [
      MOCK_WORKER_PATH,
      "exec",
      "--json",
      "--skip-git-repo-check",
      "-m",
      "demo-model-1",
      "--sandbox",
      "workspace-write",
      "-o",
      path.join(root, "last.txt"),
      "--tier-flag",
      "-",
    ]);
    assert.equal(codexFresh.stdin, "build feature");

    const codexResume = buildInvocation(codexDriver, {
      mode: "readOnly",
      model: "demo-model-1",
      lastMessageFile: path.join(root, "last.txt"),
      sessionId: "thr_abc123",
      prompt: "continue review",
      env,
    });
    assert.deepEqual(codexResume.args, [
      MOCK_WORKER_PATH,
      "exec",
      "--json",
      "--skip-git-repo-check",
      "-m",
      "demo-model-1",
      "--sandbox",
      "read-only",
      "-o",
      path.join(root, "last.txt"),
      "resume",
      "thr_abc123",
      "-",
    ]);

    const agyDriver = { ...loadDriver("agy", env), command: MOCK_WORKER_PATH };
    const agyFresh = buildInvocation(agyDriver, {
      mode: "write",
      model: "gemini-4-neon-xhigh",
      effort: "high",
      cwd: path.join(root, "acme-shop"),
      logFile: path.join(root, "worker.log"),
      prompt: "fix $& bug",
      env,
    });
    assert.deepEqual(agyFresh.args, [
      MOCK_WORKER_PATH,
      "--no-server",
      "--print-timeout",
      "0",
      "--model",
      "gemini-4-neon-xhigh",
      "--effort",
      "high",
      "--mode",
      "auto",
      "--log-file",
      path.join(root, "worker.log"),
      "--new-project",
      "--add-dir",
      path.join(root, "acme-shop"),
      "--print=fix $& bug",
    ]);
  });

  it("refuses unsupported readOnly, bad model/sessionId tokens, control chars, and >30000-char arg prompts", () => {
    const { root, env } = makeTempEnv();

    const opencodeDriver = { ...loadDriver("opencode", env), command: MOCK_WORKER_PATH };
    assert.throws(
      () => buildInvocation(opencodeDriver, { mode: "readOnly", prompt: "review", env }),
      (err) => err?.code === "ERR_READ_ONLY_UNSUPPORTED",
    );
    assert.throws(
      () => buildInvocation(opencodeDriver, { model: "--evil flag", prompt: "hi", env }),
      (err) => err?.code === "ERR_INVALID_ARGUMENT",
    );
    assert.throws(
      () => buildInvocation(opencodeDriver, { sessionId: "bad;id", prompt: "hi", env }),
      (err) => err?.code === "ERR_INVALID_ARGUMENT",
    );
    assert.throws(
      () => buildInvocation(opencodeDriver, { tierArgs: ["ok", "bad\u001b[31m"], prompt: "hi", env }),
      (err) => err?.code === "ERR_INVALID_ARGUMENT",
    );

    const agyDriver = { ...loadDriver("agy", env), command: MOCK_WORKER_PATH };
    assert.throws(
      () =>
        buildInvocation(agyDriver, {
          cwd: root,
          logFile: path.join(root, "w.log"),
          prompt: "a".repeat(30_001),
          env,
        }),
      (err) => err?.code === "ERR_PROMPT_TOO_LARGE",
    );
    assert.doesNotThrow(() =>
      buildInvocation(agyDriver, {
        cwd: root,
        logFile: path.join(root, "w.log"),
        prompt: "a".repeat(30_000),
        env,
      }),
    );
    assert.throws(
      () =>
        buildInvocation(agyDriver, {
          cwd: root,
          logFile: path.join(root, "w.log"),
          prompt: "contains\u0000nul",
          env,
        }),
      (err) => err?.code === "ERR_INVALID_ARGUMENT",
    );
    assert.throws(
      () =>
        buildInvocation(agyDriver, {
          cwd: `${root}\ninjected`,
          logFile: path.join(root, "w.log"),
          prompt: "ok",
          env,
        }),
      (err) => err?.code === "ERR_INVALID_ARGUMENT",
    );
  });
});
