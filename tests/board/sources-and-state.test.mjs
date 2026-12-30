import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { DEFAULT_CONFIG } from "../../lib/config.mjs";
import { writeFileAtomic, writeJsonAtomic } from "../../lib/json-store.mjs";
import { harnessPaths } from "../../lib/paths.mjs";
import { currentHostId } from "../../lib/process-table.mjs";
import { createRun } from "../../lib/run-records.mjs";
import { writeSession } from "../../lib/session-records.mjs";
import { computeRunLabel, createStateCollector } from "../../live-board/lib/board-state.mjs";
import { filetimeToEpochMs, isClaudeSessionLive } from "../../live-board/lib/sources/claude-code.mjs";
import { read as readCodexSource, readRolloutHeadAndTail } from "../../live-board/lib/sources/codex.mjs";
import { loadBadgeMap, loadSources, resolveOrchestratorBadge } from "../../live-board/lib/sources/index.mjs";

const FILETIME_EPOCH_DIFF_TICKS = 116_444_736_000_000_000n;
const tempDirs = [];

function makeTempSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-harness-board-state-"));
  tempDirs.push(root);
  const workDir = path.join(root, "acme-shop");
  fs.mkdirSync(workDir, { recursive: true });
  return {
    root,
    workDir,
    env: {
      CLI_HARNESS_TEST: "1",
      CLI_HARNESS_USER_HOME: root,
      CLI_HARNESS_HOME: path.join(root, ".cli-harness"),
      CLI_HARNESS_PORT: "0",
    },
  };
}

function epochMsToFiletimeString(epochMs) {
  return (BigInt(epochMs) * 10_000n + FILETIME_EPOCH_DIFF_TICKS).toString();
}

function makeProcMap(entries) {
  const map = new Map();
  for (const entry of entries) {
    map.set(entry.pid, {
      parentPid: 1,
      pgid: null,
      startId: entry.createdAt ?? 1_798_000_000_000,
      workingSet: 64 * 1024 * 1024,
      commandLine: null,
      ...entry,
    });
  }
  return map;
}

function writeValidConfig(env, overrides = {}) {
  const config = structuredClone(DEFAULT_CONFIG);
  if (overrides.watchdog) Object.assign(config.watchdog, overrides.watchdog);
  if (overrides.board) Object.assign(config.board, overrides.board);
  writeJsonAtomic(harnessPaths(env).config, config, { env });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("live-board/lib/sources registry, badges, and secret-file isolation", () => {
  it("loads registered, claude-code, and codex sources and maps adapter badges with Custom fallback", async () => {
    const sources = await loadSources();
    assert.deepEqual(
      sources.map((src) => src.id),
      ["registered", "codex", "claude-code"],
    );

    const badgeMap = loadBadgeMap();
    assert.equal(resolveOrchestratorBadge("claude-code", badgeMap).label, "Claude");
    assert.equal(resolveOrchestratorBadge("codex", badgeMap).label, "Codex");
    assert.equal(resolveOrchestratorBadge("opencode", badgeMap).label, "OpenCode");
    assert.deepEqual(resolveOrchestratorBadge("unknown-tool", badgeMap), {
      label: "Custom",
      color: "#64748b",
    });
  });

  it("checks Claude session liveness with FILETIME only on win32 and PID+startedAt window on POSIX", () => {
    const baseMs = 1_798_000_000_000;
    const procStartStr = epochMsToFiletimeString(baseMs);
    const procStartNum = Number(procStartStr);

    assert.equal(filetimeToEpochMs(procStartStr), baseMs);
    assert.ok(Math.abs(filetimeToEpochMs(procStartNum) - baseMs) <= 1);
    assert.equal(filetimeToEpochMs("100"), null);

    const procs = makeProcMap([
      { pid: 1001, name: "claude", createdAt: baseMs + 2_000 },
      { pid: 1002, name: "claude", createdAt: baseMs + 2_001 },
      { pid: 1003, name: "node", createdAt: baseMs - 500 },
      { pid: 1004, name: "node", createdAt: baseMs + 5_000 },
    ]);

    // Windows: uses procStart FILETIME (+/- 2000ms boundary)
    assert.equal(isClaudeSessionLive({ pid: 1001, procStart: procStartStr, startedAt: baseMs - 50_000 }, procs, "win32"), true);
    assert.equal(isClaudeSessionLive({ pid: 1002, procStart: procStartStr, startedAt: baseMs }, procs, "win32"), false);
    assert.equal(isClaudeSessionLive({ pid: 1003, procStart: "bad-filetime", startedAt: baseMs }, procs, "win32"), true);

    // Linux & macOS: ignores procStart FILETIME and checks PID + startedAt window
    assert.equal(isClaudeSessionLive({ pid: 1001, procStart: procStartStr, startedAt: baseMs - 50_000 }, procs, "linux"), false);
    assert.equal(isClaudeSessionLive({ pid: 1003, procStart: "999999999999999999", startedAt: baseMs }, procs, "darwin"), true);
    assert.equal(isClaudeSessionLive({ pid: 1004, procStart: null, startedAt: baseMs }, procs, "linux"), false);
    assert.equal(isClaudeSessionLive({ pid: 9999, procStart: procStartStr, startedAt: baseMs }, procs, "win32"), false);
    assert.equal(isClaudeSessionLive({ pid: 1001, procStart: procStartStr, startedAt: baseMs }, null, "win32"), false);
  });

  it("never opens *.key, auth.json, or credential files anywhere under user home or harness home", async (t) => {
    const { root, workDir, env } = makeTempSandbox();
    const paths = harnessPaths(env);
    const claudeDir = path.join(root, ".claude");
    const claudeSessions = path.join(claudeDir, "sessions");
    const codexDir = path.join(root, ".codex");
    const codexSessions = path.join(codexDir, "sessions", "2026", "12", "30");
    for (const dir of [claudeSessions, codexSessions, paths.sessions, paths.runs, paths.status]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const forbiddenFiles = [
      path.join(claudeDir, "auth.json"),
      path.join(claudeDir, ".credentials.json"),
      path.join(claudeDir, "secret.key"),
      path.join(claudeSessions, "1234.key"),
      path.join(claudeSessions, "auth.json"),
      path.join(claudeSessions, "credentials.json"),
      path.join(claudeSessions, "oauth-credentials.json"),
      path.join(codexDir, "auth.json"),
      path.join(codexDir, "credentials.json"),
      path.join(codexDir, "token.key"),
      path.join(codexSessions, "auth.json"),
      path.join(codexSessions, "rollout-credentials.jsonl"),
      path.join(codexSessions, "rollout-secret.key"),
      path.join(paths.sessions, "auth.json"),
      path.join(paths.sessions, "credentials.json"),
      path.join(paths.sessions, ".credentials.json"),
      path.join(paths.sessions, "private.key"),
      path.join(paths.runs, "auth.json"),
      path.join(paths.runs, "credentials.json"),
      path.join(paths.runs, "api.key"),
      path.join(paths.status, "auth.json"),
      path.join(paths.status, "token.key"),
    ];
    for (const filePath of forbiddenFiles) {
      fs.writeFileSync(filePath, '{"apiKey":"NEVER_OPEN_THIS"}\n', "utf8");
    }

    const baseMs = 1_798_000_000_000;
    fs.writeFileSync(
      path.join(claudeSessions, "2001.json"),
      JSON.stringify({
        pid: 2001,
        sessionId: "ses-claude-live-1",
        cwd: workDir,
        startedAt: baseMs,
        procStart: epochMsToFiletimeString(baseMs),
      }),
      "utf8",
    );

    const isForbidden = (candidate) => {
      const base = path.basename(String(candidate)).toLowerCase();
      return base.endsWith(".key") || base === "auth.json" || base.includes("credential");
    };
    const assertNotForbidden = (candidate) => {
      assert.equal(isForbidden(candidate), false, `Must never open sensitive file: ${String(candidate)}`);
    };

    t.mock.method(fs, "openSync", ((orig) => function (...args) {
      assertNotForbidden(args[0]);
      return orig.apply(this, args);
    })(fs.openSync));
    t.mock.method(fs, "readFileSync", ((orig) => function (...args) {
      assertNotForbidden(args[0]);
      return orig.apply(this, args);
    })(fs.readFileSync));

    const collector = createStateCollector({
      env,
      now: () => baseMs + 10_000,
      platform: "win32",
      queryProcesses: async () => makeProcMap([{ pid: 2001, name: "claude.exe", createdAt: baseMs }]),
    });
    const state = await collector.collectState();
    assert.equal(state.sessions.length, 1);
    assert.equal(state.sessions[0].sessionId, "ses-claude-live-1");
    assert.equal(state.sessions[0].orchestrator, "claude-code");
    assert.equal(state.sessions[0].badge.label, "Claude");
  });
});

describe("live-board/lib/sources/codex.mjs bounded rollout reads and filtering", () => {
  it("reads only head and tail of a 200 MB rollout file and keeps byte count <= 100 KB", (t) => {
    const { root, workDir, env } = makeTempSandbox();
    const rolloutDir = path.join(root, ".codex", "sessions", "2026", "12", "30");
    fs.mkdirSync(rolloutDir, { recursive: true });
    const hugePath = path.join(rolloutDir, "rollout-2026-12-30T10-00-00-huge-1.jsonl");

    const fileSize = 200 * 1024 * 1024;
    const headLine =
      JSON.stringify({
        timestamp: "2026-12-30T10:00:00.000Z",
        type: "session_meta",
        payload: { id: "thr-huge-1", cwd: workDir, originator: "codex_cli_rs", git: { branch: "feat/huge" } },
      }) + "\n";
    const tailLine =
      "\n" +
      JSON.stringify({
        timestamp: "2026-12-30T10:05:00.000Z",
        type: "turn_context",
        payload: { model: "gpt-5.4-codex", cwd: workDir },
      }) +
      "\n";

    const fd = fs.openSync(hugePath, "w");
    try {
      fs.ftruncateSync(fd, fileSize);
      fs.writeSync(fd, Buffer.from(headLine, "utf8"), 0, Buffer.byteLength(headLine), 0);
      const tailBuf = Buffer.from(tailLine, "utf8");
      fs.writeSync(fd, tailBuf, 0, tailBuf.length, fileSize - tailBuf.length);
    } finally {
      fs.closeSync(fd);
    }
    assert.equal(fs.statSync(hugePath).size, fileSize);

    let osReadBytes = 0;
    t.mock.method(fs, "readSync", ((orig) => function (...args) {
      const n = orig.apply(this, args);
      osReadBytes += n;
      return n;
    })(fs.readSync));

    const sample = readRolloutHeadAndTail(hugePath);
    assert.ok(sample);
    assert.equal(sample.size, fileSize);
    assert.equal(sample.bytesRead, osReadBytes);
    assert.ok(osReadBytes <= 100 * 1024, `expected bounded read <= 100 KB, got ${osReadBytes}`);

    fs.writeFileSync(
      path.join(root, ".codex", "session_index.jsonl"),
      JSON.stringify({ id: "thr-huge-1", thread_name: "Huge Rollout Session" }) + "\n",
      "utf8",
    );

    osReadBytes = 0;
    const outcome = readCodexSource({ env, now: Date.now() });
    assert.equal(outcome.sessions.length, 1);
    assert.equal(outcome.workers.length, 0);
    assert.equal(outcome.sessions[0].titleEn, "Huge Rollout Session");
    assert.equal(outcome.sessions[0].branch, "feat/huge");
    assert.ok(osReadBytes <= 100 * 1024);
  });

  it("skips corrupt, empty, stale (>24h), and >1 MB unbroken files while separating codex_exec runs into workers", () => {
    const { root, workDir, env } = makeTempSandbox();
    const now = Date.now();
    const rolloutDir = path.join(root, ".codex", "sessions", "2026", "12", "30");
    fs.mkdirSync(rolloutDir, { recursive: true });

    fs.writeFileSync(path.join(rolloutDir, "rollout-empty.jsonl"), "", "utf8");
    fs.writeFileSync(path.join(rolloutDir, "rollout-half.jsonl"), '{"type":"session_meta","payload":', "utf8");
    fs.writeFileSync(path.join(rolloutDir, "rollout-unterminated.jsonl"), "x".repeat(1024 * 1024 + 512), "utf8");

    const stalePath = path.join(rolloutDir, "rollout-stale.jsonl");
    fs.writeFileSync(
      stalePath,
      JSON.stringify({ type: "session_meta", payload: { id: "thr-stale", originator: "codex_cli_rs" } }) + "\n",
      "utf8",
    );
    const oldSec = (now - 25 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(stalePath, oldSec, oldSec);

    fs.writeFileSync(
      path.join(rolloutDir, "rollout-interactive.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "thr-main", cwd: workDir, originator: "codex_cli_rs" } }),
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.4" } }),
        '{"type":"event_msg","truncated',
      ].join("\n"),
      "utf8",
    );

    const execPath = path.join(rolloutDir, "rollout-exec.jsonl");
    fs.writeFileSync(
      execPath,
      JSON.stringify({ type: "session_meta", payload: { id: "thr-exec-1", cwd: workDir, originator: "codex_exec" } }) + "\n",
      "utf8",
    );

    const outcome = readCodexSource({ env, now });
    assert.deepEqual(outcome.sessions.map((s) => s.sessionId), ["thr-main"]);
    assert.deepEqual(outcome.workers.map((w) => w.runId), ["codex-exec-thr-exec-1"]);
    assert.equal(outcome.workers[0].label, "running");
  });
});

describe("live-board/lib/board-state.mjs workers, foreign hosts, checklists, and process caching", () => {
  it("computes all 8 worker labels, config-driven overLongRun, foreign host display-only isolation, and omits untracked processes", async () => {
    const { root, workDir, env } = makeTempSandbox();
    const now = 1_798_000_000_000;
    const localHost = currentHostId();
    const foreignHost = "linux:remote-host:boot-999";

    writeValidConfig(env, { watchdog: { stallMinutes: 20, longRunMinutes: 45 }, board: { language: "ar" } });
    writeSession(
      {
        slug: "acme-shop--main",
        orchestrator: "opencode",
        sessionId: "ses-oc-1",
        titleEn: "Acme Checkout",
        titleAr: "سلة أكمي",
        cwd: workDir,
        branch: "main",
        status: "active",
        startedAt: now - 60_000,
        updatedAt: now - 1_000,
      },
      env,
    );

    // Exhaustive label table across all 8 required labels
    const labelCases = [
      { name: "running", rec: { status: "running", hostId: localHost, lastActivityAt: now - 1_000 }, want: "running" },
      { name: "quiet boundary", rec: { status: "running", hostId: localHost, lastActivityAt: now - 10 * 60 * 1000 }, want: "quiet" },
      { name: "orphaned refused", rec: { status: "running", hostId: localHost, terminateRefused: true, lastActivityAt: now }, want: "orphaned" },
      { name: "orphaned relay missing", rec: { status: "running", hostId: localHost, relayMissingSince: now - 5_000, lastActivityAt: now }, want: "orphaned" },
      { name: "completed -> finished", rec: { status: "completed", hostId: localHost }, want: "finished" },
      { name: "exited -> finished", rec: { status: "exited", hostId: localHost }, want: "finished" },
      { name: "timeout -> timed_out", rec: { status: "timeout", hostId: localHost }, want: "timed_out" },
      { name: "failed -> failed", rec: { status: "failed", hostId: localHost }, want: "failed" },
      { name: "orphan_ended -> ended", rec: { status: "orphan_ended", hostId: localHost }, want: "ended" },
      { name: "aborted -> ended", rec: { status: "aborted", hostId: localHost }, want: "ended" },
      { name: "foreign silent == 24h -> quiet", rec: { status: "running", hostId: foreignHost, lastActivityAt: now - 24 * 60 * 60 * 1000 }, want: "quiet" },
      { name: "foreign silent > 24h -> unknown", rec: { status: "running", hostId: foreignHost, lastActivityAt: now - 24 * 60 * 60 * 1000 - 1 }, want: "unknown" },
    ];
    for (const tc of labelCases) {
      assert.equal(computeRunLabel(tc.rec, now, localHost), tc.want, `mismatch for ${tc.name}`);
    }

    // Local running quiet worker exceeding custom longRunMinutes (45m)
    createRun(
      {
        runId: "run-quiet-over",
        orchestrator: "opencode",
        sessionId: "ses-oc-1",
        workerPid: 3001,
        workerStartId: now - 50 * 60 * 1000,
        startedAt: now - 50 * 60 * 1000,
        lastActivityAt: now - 11 * 60 * 1000,
      },
      env,
    );
    // Local orphaned worker with verified descendant + stale older process referencing same parentPid
    createRun(
      {
        runId: "run-orphan-local",
        orchestrator: "opencode",
        sessionId: "ses-oc-1",
        workerPid: 3002,
        workerStartId: now - 20 * 60 * 1000,
        startedAt: now - 20 * 60 * 1000,
        lastActivityAt: now - 5 * 60 * 1000,
        relayMissingSince: now - 60_000,
      },
      env,
    );
    // Local ended worker (orphan_ended)
    const endedHandle = createRun(
      {
        runId: "run-ended-1",
        orchestrator: "opencode",
        sessionId: "ses-oc-1",
        startedAt: now - 80 * 60 * 1000,
        lastActivityAt: now - 70 * 60 * 1000,
      },
      env,
    );
    endedHandle.finish({ status: "orphan_ended", finishedAt: now - 65 * 60 * 1000 });

    // Foreign host running record sharing the exact same PID & startId as a local process — must NEVER match locally!
    createRun(
      {
        runId: "run-foreign-silent",
        hostId: foreignHost,
        orchestrator: "custom-agent",
        sessionId: null,
        workerPid: 3001,
        workerStartId: now - 50 * 60 * 1000,
        startedAt: now - 26 * 60 * 60 * 1000,
        lastActivityAt: now - 25 * 60 * 60 * 1000,
        terminateRefused: true,
      },
      env,
    );

    const procs = makeProcMap([
      { pid: 3001, parentPid: 1, name: "opencode", startId: now - 50 * 60 * 1000, createdAt: now - 50 * 60 * 1000, workingSet: 256 * 1024 * 1024 },
      { pid: 3002, parentPid: 1, name: "opencode", startId: now - 20 * 60 * 1000, createdAt: now - 20 * 60 * 1000, workingSet: 128 * 1024 * 1024 },
      { pid: 3022, parentPid: 3002, name: "node", startId: now - 19 * 60 * 1000, createdAt: now - 19 * 60 * 1000, workingSet: 32 * 1024 * 1024 },
      // Stale older process pointing to recycled parentPid 3002 must not be included
      { pid: 3099, parentPid: 3002, name: "unrelated", startId: now - 40 * 60 * 1000, createdAt: now - 40 * 60 * 1000 },
      // Untracked processes — must NEVER appear anywhere on the board!
      { pid: 4001, parentPid: 1, name: "agy.exe", startId: now - 5_000, createdAt: now - 5_000 },
      { pid: 4002, parentPid: 1, name: "opencode.exe", startId: now - 5_000, createdAt: now - 5_000 },
    ]);

    const winCollector = createStateCollector({
      env,
      now: () => now,
      hostId: localHost,
      platform: "win32",
      queryProcesses: async () => procs,
    });
    const winState = await winCollector.collectState();
    assert.deepEqual(winState.config, { language: "ar", longRunMinutes: 45 });

    const session = winState.sessions.find((s) => s.slug === "acme-shop--main");
    assert.ok(session);
    assert.equal(session.badge.label, "OpenCode");

    const quiet = session.workers.find((w) => w.runId === "run-quiet-over");
    assert.equal(quiet.label, "quiet");
    assert.equal(quiet.overLongRun, true);
    assert.equal(quiet.workingSetMb, 256);
    assert.equal(quiet.endCommand, null);

    const orphan = session.workers.find((w) => w.runId === "run-orphan-local");
    assert.equal(orphan.label, "orphaned");
    assert.equal(orphan.overLongRun, false);
    assert.equal(orphan.endCommand, "taskkill /F /PID 3002 /PID 3022");
    assert.equal(orphan.endCommand.includes("/T"), false);

    const ended = session.workers.find((w) => w.runId === "run-ended-1");
    assert.equal(ended.label, "ended");
    assert.equal(ended.overLongRun, false);

    // Untracked processes must not be listed
    const allWorkers = [...session.workers, ...winState.unassignedWorkers];
    assert.equal(allWorkers.some((w) => w.workerPid === 4001 || w.workerPid === 4002), false);

    // Foreign host record: silent > 24h => unknown, no local memory lookup, no endCommand, neutral Custom badge
    const foreign = winState.unassignedWorkers.find((w) => w.runId === "run-foreign-silent");
    assert.ok(foreign);
    assert.equal(foreign.foreignHost, true);
    assert.equal(foreign.label, "unknown");
    assert.equal(foreign.overLongRun, false);
    assert.equal(foreign.workingSetMb, null);
    assert.equal(foreign.endCommand, null);
    assert.equal(foreign.badge.label, "Custom");

    // On POSIX, orphaned endCommand uses `kill -9 <pids>` and on macOS requires kill proof
    const linuxCollector = createStateCollector({
      env,
      now: () => now,
      hostId: localHost,
      platform: "linux",
      queryProcesses: async () => procs,
    });
    const linuxState = await linuxCollector.collectState();
    const linuxOrphan = linuxState.sessions[0].workers.find((w) => w.runId === "run-orphan-local");
    assert.equal(linuxOrphan.endCommand, "kill -9 3002 3022");

    const macNoProofCollector = createStateCollector({
      env,
      now: () => now,
      hostId: localHost,
      platform: "darwin",
      queryProcesses: async () => procs,
    });
    const macState = await macNoProofCollector.collectState();
    const macOrphan = macState.sessions[0].workers.find((w) => w.runId === "run-orphan-local");
    assert.equal(macOrphan.endCommand, null, "macOS must withhold endCommand without pgid/commandLine proof");
  });

  it("links checklists from status and expanded statusDirs, warns on corrupt config.json, and handles process cache + liveness", async () => {
    const { root, workDir, env } = makeTempSandbox();
    const paths = harnessPaths(env);
    let fakeNow = 1_798_000_000_000;

    // 1. Corrupt config.json yields a warning instead of throwing
    writeFileAtomic(paths.config, "{invalid json", { env });
    writeSession(
      {
        slug: "demo-app--auth",
        orchestrator: "claude-code",
        sessionId: "ses-claude-dead",
        titleEn: "Demo Auth",
        cwd: workDir,
        branch: "main",
        status: "active",
        startedAt: fakeNow - 60_000,
        updatedAt: fakeNow - 5_000,
      },
      env,
    );

    // Process query fails initially -> registered Claude stays "active" (never downgraded on null query)
    let queryCalls = 0;
    let nextResult = null;
    const collector = createStateCollector({
      env,
      now: () => fakeNow,
      processCacheTtlMs: 15_000,
      queryProcesses: async () => {
        queryCalls += 1;
        return nextResult;
      },
    });

    const first = await collector.collectState();
    assert.equal(queryCalls, 1);
    assert.equal(first.sessions[0].status, "active");
    assert.equal(first.warnings.some((w) => /config\.json/i.test(w)), true);
    assert.equal(first.warnings.some((w) => /process query failed/i.test(w)), true);

    // 2. Fix config with {userHome} statusDirs, advance past TTL, return valid empty proc map -> Claude displays idle (disk untouched!)
    const extraDir = path.join(root, "extra-status");
    fs.mkdirSync(extraDir, { recursive: true });
    writeValidConfig(env, { board: { statusDirs: ["{userHome}/extra-status"] } });
    fs.mkdirSync(paths.status, { recursive: true });
    fs.writeFileSync(
      path.join(extraDir, "linked-notes.md"),
      '# Extra\n- Session: "demo auth"\n## Part A\n- [x] Ship login `abc1234`, pushed\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(extraDir, "standalone.md"),
      "# Standalone Complete\n## Misc\n- [x] Finished\nWaiting on you: None\n",
      "utf8",
    );

    fakeNow += 15_000;
    nextResult = new Map();
    const second = await collector.collectState();
    assert.equal(queryCalls, 2);
    assert.deepEqual(second.warnings, []);
    const linked = second.sessions.find((s) => s.slug === "demo-app--auth");
    assert.equal(linked.status, "idle", "valid proc map without live Claude PID displays idle");
    assert.equal(linked.checklist.groups[0].title, "Part A");

    // Verify persisted session record on disk was NOT mutated
    const diskRec = JSON.parse(fs.readFileSync(path.join(paths.sessions, "demo-app--auth.json"), "utf8"));
    assert.equal(diskRec.status, "active");

    const standalone = second.sessions.find((s) => s.sessionId === null);
    assert.ok(standalone);
    assert.equal(standalone.status, "done");
    assert.equal(standalone.badge.label, "Custom");

    // 3. Within 15s TTL -> cache hit without calling queryProcesses again
    fakeNow += 10_000;
    await collector.collectState();
    assert.equal(queryCalls, 2);

    // 4. Stale-while-revalidate: hanging refresh returns snapshot immediately within 4x TTL, waits past 4x TTL
    fakeNow += 15_000;
    let releaseHang;
    const hangPromise = new Promise((resolve) => {
      releaseHang = resolve;
    });
    const prevCollector = createStateCollector({
      env,
      now: () => fakeNow,
      processCacheTtlMs: 15_000,
      queryProcesses: async () => {
        queryCalls += 1;
        if (queryCalls === 4) {
          await hangPromise;
          return null;
        }
        return new Map();
      },
    });
    await prevCollector.collectState();
    assert.equal(queryCalls, 3);

    fakeNow += 15_000;
    const duringHang = await prevCollector.collectState();
    assert.equal(queryCalls, 4);
    assert.deepEqual(duringHang.warnings, []);

    releaseHang();
    await new Promise((r) => setTimeout(r, 15));
    const afterFailure = await prevCollector.collectState();
    assert.equal(afterFailure.warnings.some((w) => /last known/i.test(w)), true);

    // 5. longRunMinutes = 0 disables overLongRun; recent foreign host keeps quiet/running without local lookup
    writeValidConfig(env, { watchdog: { stallMinutes: 20, longRunMinutes: 0 } });
    createRun(
      {
        runId: "run-foreign-recent",
        hostId: "darwin:other-laptop:boot-2",
        orchestrator: "codex",
        workerPid: 9999,
        workerStartId: fakeNow - 200 * 60 * 1000,
        startedAt: fakeNow - 200 * 60 * 1000,
        lastActivityAt: fakeNow - 30_000,
      },
      env,
    );
    const disabledLongRun = createStateCollector({
      env,
      now: () => fakeNow,
      queryProcesses: async () => makeProcMap([{ pid: 9999, name: "codex", startId: fakeNow - 200 * 60 * 1000, workingSet: 500 * 1024 * 1024 }]),
    });
    const state5 = await disabledLongRun.collectState();
    const recentForeign = state5.unassignedWorkers.find((w) => w.runId === "run-foreign-recent");
    assert.equal(recentForeign.label, "running");
    assert.equal(recentForeign.overLongRun, false);
    assert.equal(recentForeign.workingSetMb, null);
    assert.equal(recentForeign.foreignHost, true);
  });
});
