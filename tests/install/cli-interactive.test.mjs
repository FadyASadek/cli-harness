import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { runCli } from "../../install.mjs";
import { parseBlock } from "../../lib/install/block.mjs";
import { harnessPaths } from "../../lib/paths.mjs";
import {
  assertSnapshotsEqual,
  createFixtureSourceTree,
  createTempWorkspace,
  snapshotDir,
} from "./helpers.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const INSTALL_MJS = path.join(REPO_ROOT, "install.mjs");
const INSTALL_PS1 = path.join(REPO_ROOT, "install.ps1");
const workspaces = [];

function makeWorkspace() {
  const ws = createTempWorkspace("cli-harness-cli-");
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

afterEach(() => {
  while (workspaces.length > 0) {
    workspaces.pop().cleanup();
  }
});

describe("install.mjs non-interactive CLI, dry-run, check, uninstall, and summary", () => {
  it("supports --help, rejects unknown flags/choices with exit 2, and leaves temp home untouched on --dry-run", async () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const before = snapshotDir(ws.homeDir);

    const helpIo = createMockIo([], false);
    const helpCode = await runCli(["--help"], { ...helpIo, env: ws.env, sourceRoot });
    assert.equal(helpCode, 0);
    assert.equal(helpIo.getStdout().includes("--allow-codex-rules"), true);

    for (const badArgs of [
      ["--force"],
      ["--orchestrators", "unknown-orch", "--preset", "anthropic", "--home", ws.homeDir, "--yes"],
      ["--orchestrators", "claude-code", "--worker", "unknown-worker", "--home", ws.homeDir, "--yes"],
      ["--orchestrators", "claude-code", "--preset", "unknown-preset", "--home", ws.homeDir, "--yes"],
      ["--orchestrators", "claude-code", "--preset", "anthropic", "--home", ws.homeDir],
      ["--home", ws.homeDir, "--yes"],
      ["--uninstall", "--home", ws.homeDir],
    ]) {
      const io = createMockIo([], false);
      const code = await runCli(badArgs, { ...io, env: ws.env, sourceRoot });
      assert.equal(code, 2, `expected exit 2 for ${JSON.stringify(badArgs)}, stderr=${io.getStderr()}`);
    }

    const dryIo = createMockIo([], false);
    const dryCode = await runCli(
      ["--orchestrators", "claude-code,codex", "--preset", "anthropic", "--home", ws.homeDir, "--dry-run"],
      { ...dryIo, env: ws.env, sourceRoot },
    );
    assert.equal(dryCode, 0);
    assert.equal(dryIo.getStdout().includes("Codex sandbox rules (requires separate approval):"), true);
    assert.equal(dryIo.getStdout().includes("CREATE"), true);
    assertSnapshotsEqual(snapshotDir(ws.homeDir), before, "--dry-run and exit-2 refusals must touch nothing");
  });

  it("runs full non-interactive install -> check -> uninstall with summary and Codex rules gate", async () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const homeWithSpaces = path.join(ws.root, "demo user home");
    fs.mkdirSync(homeWithSpaces, { recursive: true });

    // Pre-existing CLAUDE.md so backup is created and reported in summary.
    const claudeMd = path.join(homeWithSpaces, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, "# Original Acme instructions\n", "utf8");
    const claudeBefore = snapshotDir(path.join(homeWithSpaces, ".claude"));

    // 1. Non-TTY install WITHOUT --allow-codex-rules skips Codex rules with notice.
    const installIo = createMockIo([], false);
    const installCode = await runCli(
      ["--orchestrators", "claude-code,codex", "--preset", "openai", "--home", homeWithSpaces, "--yes"],
      { ...installIo, env: { CLI_HARNESS_TEST: "1" }, sourceRoot },
    );
    assert.equal(installCode, 0, installIo.getStderr());
    const summary = installIo.getStdout();
    assert.equal(summary.includes("CLi-Harness install complete."), true);
    assert.equal(summary.includes("Backup:"), true);
    assert.equal(summary.includes("Undo:"), true);
    assert.equal(summary.includes("Next:"), true);
    assert.equal(summary.includes("Skipped Codex sandbox rules"), true);
    assert.equal(fs.existsSync(path.join(homeWithSpaces, ".codex", "rules", "default.rules")), false);

    // 2. --check passes with exit 0 and touches nothing.
    const beforeCheck = snapshotDir(homeWithSpaces);
    const checkIo = createMockIo([], false);
    const checkCode = await runCli(["--check", "--home", homeWithSpaces], {
      ...checkIo,
      env: { CLI_HARNESS_TEST: "1" },
      sourceRoot,
    });
    assert.equal(checkCode, 0, checkIo.getStdout());
    assertSnapshotsEqual(snapshotDir(homeWithSpaces), beforeCheck);

    // 3. Re-run with --allow-codex-rules installs Codex rules cleanly.
    const rulesIo = createMockIo([], false);
    const rulesCode = await runCli(
      [
        "--orchestrators",
        "claude-code,codex",
        "--home",
        homeWithSpaces,
        "--yes",
        "--allow-codex-rules",
      ],
      { ...rulesIo, env: { CLI_HARNESS_TEST: "1" }, sourceRoot },
    );
    assert.equal(rulesCode, 0, rulesIo.getStderr());
    const rulesPath = path.join(homeWithSpaces, ".codex", "rules", "default.rules");
    assert.equal(parseBlock(fs.readFileSync(rulesPath, "utf8"), { comment: "#" }).intact, true);

    // 4. Uninstall restores CLAUDE.md byte-for-byte and prints uninstall summary.
    const uninstallIo = createMockIo([], false);
    const uninstallCode = await runCli(
      ["--uninstall", "--force-config", "--home", homeWithSpaces, "--yes"],
      { ...uninstallIo, env: { CLI_HARNESS_TEST: "1" }, sourceRoot },
    );
    assert.equal(uninstallCode, 0, uninstallIo.getStderr());
    assert.equal(uninstallIo.getStdout().includes("CLi-Harness uninstall complete."), true);
    assert.equal(uninstallIo.getStdout().includes("Backup:"), true);
    assert.equal(uninstallIo.getStdout().includes("Undo:"), true);
    assertSnapshotsEqual(snapshotDir(path.join(homeWithSpaces, ".claude")), claudeBefore);
    assert.equal(fs.existsSync(rulesPath), false);
    assert.equal(fs.existsSync(harnessPaths({ CLI_HARNESS_USER_HOME: homeWithSpaces }).config), false);
  });

  it("installs this repository into an empty home, runs the installed commands, and uninstalls it again", () => {
    const ws = makeWorkspace();
    const env = { ...process.env, ...ws.env };
    const run = (script, ...args) =>
      spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8", windowsHide: true });
    const appDir = path.join(ws.homeDir, ".cli-harness", "app");

    const installed = run(INSTALL_MJS, "--orchestrators", "claude-code,codex", "--preset", "opencode-deepseek", "--yes");
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(run(INSTALL_MJS, "--check").status, 0);
    assert.match(run(path.join(appDir, "bin", "relay.mjs"), "--help").stdout, /--brief/);
    assert.match(run(path.join(appDir, "live-board", "board-cli.mjs"), "--help").stdout, /waiting/);

    const removed = run(INSTALL_MJS, "--uninstall", "--force-config", "--yes");
    assert.equal(removed.status, 0, removed.stderr);
    assert.deepEqual(fs.readdirSync(ws.homeDir), [".cli-harness"]);
    assert.deepEqual(fs.readdirSync(path.join(ws.homeDir, ".cli-harness")), ["backups"]);

    // Unknown flag still exits 2 before source check.
    const badFlag = spawnSync(process.execPath, [INSTALL_MJS, "--bogus-flag"], {
      env: { ...process.env, CLI_HARNESS_TEST: "1" },
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(badFlag.status, 2);
  });
});

describe("install.mjs interactive TTY prompts and separate Codex rules approval", () => {
  it("shows the full plan before confirmation, cancels cleanly on 'n', and asks a separate yes for Codex rules", async () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const before = snapshotDir(ws.homeDir);

    // 1. User selects claude-code,codex -> preset anthropic -> declines main confirmation ('n') -> nothing written.
    const cancelIo = createMockIo(["claude-code,codex", "anthropic", "n"], true);
    const cancelCode = await runCli(["--home", ws.homeDir], { ...cancelIo, env: ws.env, sourceRoot });
    assert.equal(cancelCode, 0);
    const cancelOut = cancelIo.getStdout();
    const planPos = cancelOut.indexOf("CLi-Harness install plan");
    const confirmPos = cancelOut.indexOf("Apply this install plan?");
    assert.ok(planPos !== -1 && confirmPos > planPos, "plan must be shown before confirmation prompt");
    assert.equal(cancelOut.includes("Cancelled. No changes were made."), true);
    assertSnapshotsEqual(snapshotDir(ws.homeDir), before);

    // 2. User confirms main install ('y'), declines Codex rules ('n') -> installs rest, skips Codex rules with notice.
    const declineRulesIo = createMockIo(["claude-code,codex", "anthropic", "y", "n"], true);
    const declineRulesCode = await runCli(["--home", ws.homeDir], { ...declineRulesIo, env: ws.env, sourceRoot });
    assert.equal(declineRulesCode, 0, declineRulesIo.getStderr());
    assert.equal(declineRulesIo.getStdout().includes("Apply Codex sandbox rules"), true);
    assert.equal(declineRulesIo.getStdout().includes("Skipped Codex sandbox rules"), true);
    assert.equal(fs.existsSync(path.join(ws.homeDir, ".claude", "CLAUDE.md")), true);
    assert.equal(fs.existsSync(path.join(ws.homeDir, ".codex", "AGENTS.md")), true);
    assert.equal(fs.existsSync(path.join(ws.homeDir, ".codex", "rules", "default.rules")), false);

    // 3. Even with --yes on a TTY, Codex rules STILL asks a separate confirmation; answering 'y' applies it!
    const approveRulesIo = createMockIo(["y"], true);
    const approveRulesCode = await runCli(
      ["--orchestrators", "claude-code,codex", "--home", ws.homeDir, "--yes"],
      { ...approveRulesIo, env: ws.env, sourceRoot },
    );
    assert.equal(approveRulesCode, 0, approveRulesIo.getStderr());
    assert.equal(approveRulesIo.getStdout().includes("Apply Codex sandbox rules"), true);
    assert.equal(fs.existsSync(path.join(ws.homeDir, ".codex", "rules", "default.rules")), true);
  });

  it("prompts for generic instruction file, retries invalid input, and supports interactive uninstall confirm", async () => {
    const ws = makeWorkspace();
    const sourceRoot = createFixtureSourceTree(ws.root, { compact: true });
    const genericFile = path.join(ws.homeDir, "demo-agent", "RULES.md");

    // Enter invalid orchestrator first to exercise retry, then "generic", then path, then preset "openai", then "y".
    const io = createMockIo(["not-valid", "generic", genericFile, "openai", "y"], true);
    const code = await runCli(["--home", ws.homeDir], { ...io, env: ws.env, sourceRoot });
    assert.equal(code, 0, io.getStderr());
    assert.equal(io.getStdout().includes("Invalid selection"), true);
    assert.equal(fs.existsSync(genericFile), true);
    assert.equal(parseBlock(fs.readFileSync(genericFile, "utf8")).intact, true);

    // Interactive uninstall declined ('n') touches nothing.
    const beforeDecline = snapshotDir(ws.homeDir);
    const declineUninstallIo = createMockIo(["n"], true);
    const declineCode = await runCli(["--uninstall", "--force-config", "--home", ws.homeDir], {
      ...declineUninstallIo,
      env: ws.env,
      sourceRoot,
    });
    assert.equal(declineCode, 0);
    assert.equal(declineUninstallIo.getStdout().includes("Cancelled. No changes were made."), true);
    assertSnapshotsEqual(snapshotDir(ws.homeDir), beforeDecline);

    // Interactive uninstall confirmed ('y') removes the installer-created genericFile.
    const confirmUninstallIo = createMockIo(["y"], true);
    const confirmCode = await runCli(["--uninstall", "--force-config", "--home", ws.homeDir], {
      ...confirmUninstallIo,
      env: ws.env,
      sourceRoot,
    });
    assert.equal(confirmCode, 0, confirmUninstallIo.getStderr());
    assert.equal(fs.existsSync(genericFile), false);
  });
});

describe("install.ps1 Windows wrapper validation and argument forwarding", () => {
  it("contains no execution-policy tricks and uses CRLF line endings", () => {
    const raw = fs.readFileSync(INSTALL_PS1, "utf8");
    assert.equal(/ExecutionPolicy/i.test(raw), false, "install.ps1 must not use execution-policy tricks");
    assert.equal(raw.includes("\r\n"), true, "install.ps1 should use CRLF");
    assert.equal(/(?<!\r)\n/.test(raw), false, "install.ps1 must not contain bare LF");
  });

  it("checks Node >= 22 and forwards arguments with spaces, quotes, backslashes, and commas unchanged", (t) => {
    if (process.platform !== "win32") {
      t.skip("PowerShell 5.1 integration test runs on Windows");
      return;
    }

    const ws = makeWorkspace();

    // 1. Copy install.ps1 next to an echo install.mjs in temp dir to verify exact raw argv forwarding.
    const psWrapperDir = path.join(ws.root, "ps-echo");
    fs.mkdirSync(psWrapperDir, { recursive: true });
    const copiedPs1 = path.join(psWrapperDir, "install.ps1");
    fs.copyFileSync(INSTALL_PS1, copiedPs1);
    fs.writeFileSync(
      path.join(psWrapperDir, "install.mjs"),
      "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
      "utf8",
    );

    const expectedArgs = [
      "--home",
      "C:\\tmp\\demo app\\folder with spaces\\",
      "--generic-file",
      'my "quoted" instructions.md',
      "--orchestrators",
      "claude-code,codex",
      "--dry-run",
    ];
    const forwardProc = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-File", copiedPs1, ...expectedArgs],
      { encoding: "utf8", windowsHide: true },
    );
    assert.equal(forwardProc.status, 0, forwardProc.stderr);
    assert.deepEqual(JSON.parse(forwardProc.stdout), expectedArgs);

    // 2. Real install.ps1 forwards --help and preserves exit 2 on unknown flags.
    const helpProc = spawnSync("powershell.exe", ["-NoProfile", "-File", INSTALL_PS1, "--help"], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(helpProc.status, 0, helpProc.stderr);
    assert.equal(helpProc.stdout.includes("Usage: node install.mjs"), true);

    const unknownProc = spawnSync("powershell.exe", ["-NoProfile", "-File", INSTALL_PS1, "--bad-flag"], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(unknownProc.status, 2);

    // 3. Rejects Node < 22 cleanly via a fake node.cmd on PATH.
    const fakeBin = path.join(ws.root, "fake-old-node");
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, "node.cmd"), "@echo off\r\necho v20.11.0\r\n", "utf8");
    const oldNodeProc = spawnSync("powershell.exe", ["-NoProfile", "-File", INSTALL_PS1, "--help"], {
      env: { ...process.env, PATH: `${fakeBin};${process.env.PATH}` },
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(oldNodeProc.status, 1);
    assert.match(oldNodeProc.stderr, /Node\.js >= 22 is required.*v20\.11\.0/);

    // 4. Rejects missing node on PATH cleanly.
    const emptyBin = path.join(ws.root, "empty-path");
    fs.mkdirSync(emptyBin, { recursive: true });
    const psExe = path.join(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const noNodeProc = spawnSync(psExe, ["-NoProfile", "-File", INSTALL_PS1, "--help"], {
      env: { ...process.env, PATH: emptyBin },
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(noNodeProc.status, 1, noNodeProc.stderr);
    assert.match(noNodeProc.stderr, /Node\.js >= 22 is required/);
  });

  function runPs1WithNodeCmd(ws, nodeCmdContent, extraArgs) {
    const psWrapperDir = path.join(ws.root, "ps-cmd-wrapper");
    const shimDir = path.join(ws.root, "shim-bin");
    fs.mkdirSync(psWrapperDir, { recursive: true });
    fs.mkdirSync(shimDir, { recursive: true });

    const copiedPs1 = path.join(psWrapperDir, "install.ps1");
    fs.copyFileSync(INSTALL_PS1, copiedPs1);
    fs.writeFileSync(
      path.join(psWrapperDir, "install.mjs"),
      "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
      "utf8",
    );
    fs.writeFileSync(path.join(shimDir, "node.cmd"), nodeCmdContent, "utf8");

    return spawnSync("powershell.exe", ["-NoProfile", "-File", copiedPs1, ...extraArgs], {
      env: { ...process.env, PATH: `${shimDir};${process.env.PATH}` },
      encoding: "utf8",
      windowsHide: true,
    });
  }

  it("forwards metacharacter arguments like a&b.md unchanged through a node.cmd launcher", (t) => {
    if (process.platform !== "win32") {
      t.skip("PowerShell 5.1 .cmd launcher test runs on Windows");
      return;
    }

    const ws = makeWorkspace();
    const proc = runPs1WithNodeCmd(ws, `@"${process.execPath}" %*\r\n`, ["--generic-file", "a&b.md"]);
    assert.equal(proc.status, 0, proc.stderr);
    assert.deepEqual(JSON.parse(proc.stdout), ["--generic-file", "a&b.md"]);
  });

  it("passes the version check when a node.cmd launcher writes a warning to stderr", (t) => {
    if (process.platform !== "win32") {
      t.skip("PowerShell 5.1 .cmd launcher test runs on Windows");
      return;
    }

    const ws = makeWorkspace();
    const proc = runPs1WithNodeCmd(
      ws,
      `@echo off\r\necho launcher warning 1>&2\r\n"${process.execPath}" %*\r\n`,
      ["--generic-file", "a&b.md"],
    );
    assert.equal(proc.status, 0, proc.stderr);
    assert.deepEqual(JSON.parse(proc.stdout), ["--generic-file", "a&b.md"]);
  });
});
