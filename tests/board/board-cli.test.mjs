import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { DEFAULT_CONFIG } from "../../lib/config.mjs";
import { writeJsonAtomic } from "../../lib/json-store.mjs";
import { harnessPaths } from "../../lib/paths.mjs";
import { parseChecklist } from "../../live-board/lib/checklist.mjs";
import { acquireLock, isPidAlive, releaseLockSync } from "../../live-board/lib/lock-file.mjs";
import { BOARD_APP_ID, BOARD_VERSION, probeBoardHealth } from "../../live-board/lib/server-health.mjs";
import { readServerState, stopBoardServer, writeServerState } from "../../live-board/lib/server-state.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI_SCRIPT = path.join(REPO_ROOT, "live-board", "board-cli.mjs");

const tempDirs = [];
const trackedEnvs = [];
const trackedPids = [];
const activeClosers = [];

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-harness-cli-"));
  tempDirs.push(root);
  const workDir = path.join(root, "acme-shop");
  fs.mkdirSync(workDir, { recursive: true });
  // Seed a minimal .git/HEAD so branch detection runs without invoking git.
  fs.mkdirSync(path.join(workDir, ".git"), { recursive: true });
  fs.writeFileSync(path.join(workDir, ".git", "HEAD"), "ref: refs/heads/feat/board-cli\n", "utf8");

  const env = {
    ...process.env,
    CLI_HARNESS_TEST: "1",
    CLI_HARNESS_USER_HOME: root,
    CLI_HARNESS_HOME: path.join(root, ".cli-harness"),
  };
  delete env.CLI_HARNESS_WORKER;
  delete env.CODEX_THREAD_ID;
  delete env.CODEX_SESSION_ID;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.OPENCODE_SESSION_ID;
  trackedEnvs.push(env);
  return { root, workDir, env };
}

async function allocateFreePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

function killPidBestEffort(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

afterEach(async () => {
  while (activeClosers.length > 0) {
    await activeClosers.pop()();
  }
  while (trackedEnvs.length > 0) {
    const env = trackedEnvs.pop();
    try {
      await stopBoardServer({ env });
    } catch {
      // Best-effort cleanup.
    }
  }
  while (trackedPids.length > 0) {
    killPidBestEffort(trackedPids.pop());
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function runCli(args, { env, cwd, timeoutMs = 15_000 }) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI_SCRIPT, ...args], {
      env,
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      rejectRun(new Error(`board-cli timed out after ${timeoutMs}ms (args=${args.join(" ")})`));
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
  });
}

function fetchBoardState(port) {
  return new Promise((resolveFetch, rejectFetch) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/state",
        method: "GET",
        agent: false,
        headers: { Host: `127.0.0.1:${port}`, Connection: "close" },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            resolveFetch({ statusCode: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
          } catch (err) {
            rejectFetch(err);
          }
        });
      },
    );
    req.on("error", rejectFetch);
    req.end();
  });
}

async function waitFor(fn, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("Timed out waiting for condition");
}

describe("live-board/board-cli.mjs help, open, status, link, and stop", { timeout: 45_000 }, () => {
  it("runs when the installation is reached through a symlinked folder", () => {
    const { root, env } = makeSandbox();
    const linkedRepo = path.join(root, "linked-app");
    fs.symlinkSync(REPO_ROOT, linkedRepo, "junction");
    for (const [script, expected] of [["board-cli.mjs", /Commands:/], ["ensure-server.mjs", /Usage: ensure-server/]]) {
      const run = spawnSync(process.execPath, [path.join(linkedRepo, "live-board", script), "--help"], { env, encoding: "utf8" });
      assert.match(run.stdout, expected, script);
    }
  });

  it("prints help text for top-level and every subcommand with exit 0", async () => {
    const sb = makeSandbox();
    const cases = [
      ["--help"],
      ["-h"],
      ["open", "--help"],
      ["status", "--help"],
      ["waiting", "--help"],
      ["link", "--help"],
      ["stop", "--help"],
    ];
    for (const args of cases) {
      const res = await runCli(args, { env: sb.env, cwd: sb.workDir });
      assert.equal(res.code, 0, `expected exit 0 for ${args.join(" ")}, stderr: ${res.stderr}`);
      assert.match(res.stdout, /Usage:/i);
    }
  });

  it("opens a session with optional Arabic title, updates status, serves via /api/state, links, and stops cleanly", async () => {
    const sb = makeSandbox();
    const port = await allocateFreePort();
    const env = {
      ...sb.env,
      CLI_HARNESS_PORT: String(port),
      CODEX_THREAD_ID: "thr-acme-open-1",
      // Lower-priority env var must lose to codex.
      CLAUDE_CODE_SESSION_ID: "cl-ignored",
    };

    // Open WITHOUT --title-ar (must succeed and persist titleAr: null)
    const open1 = await runCli(
      ["open", "--title", "Checkout Flow", "--summary", "Initial checkout pass"],
      { env, cwd: sb.workDir },
    );
    assert.equal(open1.code, 0, `open failed: ${open1.stderr}`);
    assert.match(open1.stdout, new RegExp(`Board: http://127\\.0\\.0\\.1:${port}/\\?session=acme-shop--checkout-flow\\b`));

    const health = await probeBoardHealth(port);
    assert.equal(health.status, BOARD_APP_ID);
    trackedPids.push(health.pid);

    const paths = harnessPaths(env);
    const sessionPath = path.join(paths.sessions, "acme-shop--checkout-flow.json");
    const rec1 = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
    assert.equal(rec1.orchestrator, "codex");
    assert.equal(rec1.sessionId, "thr-acme-open-1");
    assert.equal(rec1.titleEn, "Checkout Flow");
    assert.equal(rec1.titleAr, null);
    assert.equal(rec1.summaryEn, "Initial checkout pass");
    assert.equal(rec1.branch, "feat/board-cli");
    assert.equal(rec1.status, "active");

    const checklistPath = path.join(paths.status, "acme-shop--checkout-flow.md");
    const customMd = "# Custom\n- [x] Hand edited `1234abc`, local commit\n";
    fs.writeFileSync(checklistPath, customMd, "utf8");

    // Repeat open with --title-ar and explicit --orchestrator; checklist must NOT be overwritten
    const open2 = await runCli(
      ["open", "--title", "Checkout Flow v2", "--title-ar", "تدفق الدفع", "--orchestrator", "opencode"],
      { env, cwd: sb.workDir },
    );
    assert.equal(open2.code, 0, `repeat open failed: ${open2.stderr}`);
    assert.equal(fs.readFileSync(checklistPath, "utf8"), customMd);
    const rec2 = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
    assert.equal(rec2.titleAr, "تدفق الدفع");
    assert.equal(rec2.orchestrator, "opencode");

    // Update status -> waiting with bilingual summaries
    const waitStatus = await runCli(
      ["status", "waiting", "--summary", "Need sign-off", "--summary-ar", "بانتظار الاعتماد"],
      { env, cwd: sb.workDir },
    );
    assert.equal(waitStatus.code, 0, `status waiting failed: ${waitStatus.stderr}`);

    const stateRes = await fetchBoardState(port);
    assert.equal(stateRes.statusCode, 200);
    const liveSess = stateRes.body.sessions.find((s) => s.slug === "acme-shop--checkout-flow");
    assert.ok(liveSess);
    assert.equal(liveSess.status, "waiting");
    assert.equal(liveSess.badge.label, "OpenCode");
    assert.equal(liveSess.checklist.groups[0].items[0].commit, "1234abc");

    // link prints direct session link when registered, base URL otherwise
    const linkReg = await runCli(["link"], { env, cwd: sb.workDir });
    assert.equal(linkReg.code, 0);
    assert.equal(linkReg.stdout.trim(), `http://127.0.0.1:${port}/?session=acme-shop--checkout-flow`);

    const linkUnreg = await runCli(["link", "--session", "unknown-id"], { env, cwd: sb.workDir });
    assert.equal(linkUnreg.code, 0);
    assert.equal(linkUnreg.stdout.trim(), `http://127.0.0.1:${port}`);

    // stop ends ONLY the verified running server and cleans up board-server.json
    const stopRes = await runCli(["stop"], { env, cwd: sb.workDir });
    assert.equal(stopRes.code, 0, `stop failed: ${stopRes.stderr}`);
    assert.match(stopRes.stdout, /Stopped board server/i);
    assert.equal(isPidAlive(health.pid), false);
    assert.equal(readServerState(env), null);
    assert.equal((await probeBoardHealth(port)).status, "unused");

    // Second stop when not running is idempotent (exit 0)
    const stopAgain = await runCli(["stop"], { env, cwd: sb.workDir });
    assert.equal(stopAgain.code, 0);
    assert.match(stopAgain.stdout, /not running/i);
  });

  it("refuses stop when state file has mismatched startId or foreign server owns port", async () => {
    const sb = makeSandbox();
    const port = await allocateFreePort();
    const env = { ...sb.env, CLI_HARNESS_PORT: String(port), CLAUDE_CODE_SESSION_ID: "cl-stop-guard" };

    const opened = await runCli(["open", "--title", "Stop Guard", "--slug", "stop-guard"], { env, cwd: sb.workDir });
    assert.equal(opened.code, 0, `open failed: ${opened.stderr}`);
    const health = await probeBoardHealth(port);
    assert.equal(health.status, BOARD_APP_ID);
    trackedPids.push(health.pid);

    const realState = readServerState(env);
    assert.ok(realState);

    // Tamper startId -> stop MUST refuse and leave the server alive!
    writeServerState({ ...realState, startId: realState.startId + 12345 }, env);
    const badStop = await runCli(["stop"], { env, cwd: sb.workDir });
    assert.equal(badStop.code, 1);
    assert.match(badStop.stderr, /Refusing to stop/i);
    assert.equal(isPidAlive(health.pid), true, "mismatched startId must never terminate server");

    // Restore real state so afterEach cleanup stops it cleanly
    writeServerState(realState, env);

    // Foreign HTTP server on another port with a fake state file pointing to it -> refused!
    const sb2 = makeSandbox();
    const foreign = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain", Connection: "close" });
      res.end("foreign");
    });
    await new Promise((r) => foreign.listen(0, "127.0.0.1", r));
    activeClosers.push(
      () =>
        new Promise((r) => {
          foreign.close(() => r());
          foreign.closeAllConnections?.();
        }),
    );
    const foreignPort = foreign.address().port;
    const env2 = { ...sb2.env, CLI_HARNESS_PORT: String(foreignPort) };
    writeServerState({ pid: process.pid, startId: 1, version: BOARD_VERSION, port: foreignPort }, env2);
    const foreignStop = await runCli(["stop"], { env: env2, cwd: sb2.workDir });
    assert.equal(foreignStop.code, 1);
    assert.match(foreignStop.stderr, /Refusing to stop/i);
  });

  it("validates --checklist paths, syncs waiting without holding .sessions.lock, and handles races and loop protection", async () => {
    const sb = makeSandbox();
    const port = await allocateFreePort();
    const paths = harnessPaths(sb.env);
    const extraDir = path.join(sb.root, "extra-status");
    const outsideDir = path.join(sb.root, "outside");
    for (const dir of [paths.status, extraDir, outsideDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.board.statusDirs = [extraDir];
    writeJsonAtomic(paths.config, cfg, { env: sb.env });

    const validMd = path.join(extraDir, "existing.md");
    fs.writeFileSync(validMd, "# Existing Plan\n## Work\n- [x] Seeded\n", "utf8");
    const outsideMd = path.join(outsideDir, "secret.md");
    fs.writeFileSync(outsideMd, "# Secret\n", "utf8");

    const env = { ...sb.env, CLI_HARNESS_PORT: String(port), CLAUDE_CODE_SESSION_ID: "cl-wait-1" };

    // 1. Loop protection: CLI_HARNESS_WORKER=1 -> exit 2, writes nothing
    const nestedRefused = await runCli(["open", "--title", "Nested"], {
      env: { ...env, CLI_HARNESS_WORKER: "1" },
      cwd: sb.workDir,
    });
    assert.equal(nestedRefused.code, 2);
    assert.equal(fs.existsSync(paths.sessions), false);

    // 2. Bad --checklist / bad --slug / bad --orchestrator -> exit 1, writes nothing
    for (const badArgs of [
      ["open", "--title", "Bad", "--checklist", outsideMd],
      ["open", "--title", "Bad", "--slug", "../escape"],
      ["open", "--title", "Bad", "--slug", "CON"],
      ["open", "--title", "Bad", "--orchestrator", "BAD/ID"],
    ]) {
      const res = await runCli(badArgs, { env, cwd: sb.workDir });
      assert.equal(res.code, 1, `expected failure for ${badArgs.join(" ")}`);
    }
    assert.equal(fs.existsSync(paths.sessions), false);

    // 3. Valid --checklist + parallel racing open -> exactly one session record
    const openArgs = ["open", "--title", "Parallel Open", "--checklist", validMd, "--allow-nested"];
    const [o1, o2] = await Promise.all([
      runCli(openArgs, { env: { ...env, CLI_HARNESS_WORKER: "1" }, cwd: sb.workDir }),
      runCli(openArgs, { env: { ...env, CLI_HARNESS_WORKER: "1" }, cwd: sb.workDir }),
    ]);
    assert.equal(o1.code, 0, `o1 failed: ${o1.stderr}`);
    assert.equal(o2.code, 0, `o2 failed: ${o2.stderr}`);
    const health = await probeBoardHealth(port);
    trackedPids.push(health.pid);
    assert.deepEqual(
      fs.readdirSync(paths.sessions).filter((f) => f.endsWith(".json")),
      ["acme-shop--parallel-open.json"],
    );

    // 4. waiting --item syncs checklist even while .sessions.lock is held, then updates status once released
    const sessionPath = path.join(paths.sessions, "acme-shop--parallel-open.json");
    const heldLock = await acquireLock(path.join(paths.sessions, ".sessions.lock"), { waitMs: 1_000, env });
    assert.ok(heldLock);

    const waitPromise = runCli(
      ["waiting", "--item", "Approve deploy\nwith newline", "--item", "<script>alert(1)</script>"],
      { env, cwd: sb.workDir },
    );
    await waitFor(() => fs.readFileSync(validMd, "utf8").includes("1. Approve deploy with newline"));
    assert.equal(JSON.parse(fs.readFileSync(sessionPath, "utf8")).status, "active");

    releaseLockSync(heldLock);
    const waitDone = await waitPromise;
    assert.equal(waitDone.code, 0, `waiting failed: ${waitDone.stderr}`);
    assert.equal(JSON.parse(fs.readFileSync(sessionPath, "utf8")).status, "waiting");
    assert.deepEqual(parseChecklist(fs.readFileSync(validMd, "utf8")).waiting, [
      "Approve deploy with newline",
      "<script>alert(1)</script>",
    ]);

    // 5. --not-blocking keeps items visible while setting status -> active; --none clears items
    const nonBlocking = await runCli(["waiting", "--item", "FYI note", "--not-blocking"], { env, cwd: sb.workDir });
    assert.equal(nonBlocking.code, 0);
    assert.equal(JSON.parse(fs.readFileSync(sessionPath, "utf8")).status, "active");

    assert.equal((await runCli(["waiting", "--item", "Blocker"], { env, cwd: sb.workDir })).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(sessionPath, "utf8")).status, "waiting");

    const cleared = await runCli(["waiting", "--none"], { env, cwd: sb.workDir });
    assert.equal(cleared.code, 0);
    assert.equal(JSON.parse(fs.readFileSync(sessionPath, "utf8")).status, "active");
    assert.deepEqual(parseChecklist(fs.readFileSync(validMd, "utf8")).waiting, []);

    // "done" remains "done" after waiting --none
    assert.equal((await runCli(["status", "done"], { env, cwd: sb.workDir })).code, 0);
    assert.equal((await runCli(["waiting", "--none"], { env, cwd: sb.workDir })).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(sessionPath, "utf8")).status, "done");

    // Explicit --session for an unrelated ID must not inherit env orchestrator
    const explicitOpen = await runCli(
      ["open", "--session", "explicit-id-77", "--slug", "explicit-slug", "--title", "Explicit"],
      { env, cwd: sb.workDir },
    );
    assert.equal(explicitOpen.code, 0, `explicit open failed: ${explicitOpen.stderr}`);
    const explicitRec = JSON.parse(fs.readFileSync(path.join(paths.sessions, "explicit-slug.json"), "utf8"));
    assert.equal(explicitRec.orchestrator, "generic");

    // Tampered checklistPath pointing outside allowed statusDirs is refused without touching target
    const outsideBefore = fs.readFileSync(outsideMd);
    const tampered = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
    tampered.checklistPath = outsideMd;
    fs.writeFileSync(sessionPath, `${JSON.stringify(tampered, null, 2)}\n`, "utf8");
    const tamperedRes = await runCli(["waiting", "--item", "Should refuse"], { env, cwd: sb.workDir });
    assert.equal(tamperedRes.code, 1);
    assert.match(tamperedRes.stderr, /must lie directly in/i);
    assert.equal(fs.readFileSync(outsideMd).equals(outsideBefore), true);

    // Invalid flag combos refuse and leave files untouched
    const mdBefore = fs.readFileSync(validMd);
    const sessBefore = fs.readFileSync(sessionPath);
    for (const badWait of [
      ["waiting"],
      ["waiting", "--none", "--item", "x"],
      ["waiting", "--none", "--not-blocking"],
      ["waiting", "--item", "   "],
    ]) {
      const res = await runCli(badWait, { env, cwd: sb.workDir });
      assert.equal(res.code, 1);
      assert.equal(fs.readFileSync(validMd).equals(mdBefore), true);
      assert.equal(fs.readFileSync(sessionPath).equals(sessBefore), true);
    }
  });
});
