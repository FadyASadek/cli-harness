import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { harnessPaths } from "../../lib/paths.mjs";
import {
  extractIdentityPatch,
  resolveEffectiveHardTimeoutMs,
  UNTRACKED_CEILING_MS,
} from "../../lib/relay/child-lifecycle.mjs";
import { parsePorcelainZ } from "../../lib/relay/git-state.mjs";
import {
  createRelaySandbox,
  listRunFiles,
  makeMockDriver,
  makeTestConfig,
  readRunRecords,
  runRelaySync,
  spawnRelay,
  waitFor,
} from "./helpers/relay-fixture.mjs";

const sandboxes = [];

function makeSandboxWithDrivers(prefix = "relay-m2-") {
  const sb = createRelaySandbox(prefix);
  sandboxes.push(sb);
  sb.installDriver(makeMockDriver());
  sb.installDriver(
    makeMockDriver({
      id: "mock-json",
      displayName: "Mock JSON Worker",
      lastMessageArgs: null,
      output: {
        format: "json",
        messages: [{ path: "result" }],
        messageJoin: "last",
        sessionId: { from: "stdout", path: "session_id" },
        failure: [
          {
            stream: "stdout",
            where: { is_error: true },
            status: "failed",
            reason: "worker_error",
          },
        ],
      },
    }),
  );
  sb.installDriver(
    makeMockDriver({
      id: "mock-jsonl",
      displayName: "Mock JSONL Worker",
      lastMessageArgs: ["-o", "{lastMessageFile}"],
      output: {
        format: "jsonl",
        messages: [{ where: { type: "text" }, path: "part.text" }],
        messageJoin: "last",
        sessionId: { from: "stdout", where: { type: "thread.started" }, path: "thread_id" },
        failure: [],
      },
    }),
  );
  sb.installDriver(
    makeMockDriver({
      id: "mock-arg",
      displayName: "Mock Arg Worker",
      lastMessageArgs: null,
      prompt: { via: "arg", args: ["--print={prompt}"] },
    }),
  );
  sb.writeConfig(makeTestConfig());
  return sb;
}

function readResult(outDir) {
  return JSON.parse(fs.readFileSync(path.join(outDir, "result.json"), "utf8"));
}

afterEach(async () => {
  while (sandboxes.length > 0) {
    await sandboxes.pop().cleanup();
  }
});

describe("relay dispatch, output formats, lastMessageFile, and status rules", () => {
  it("dispatches text/arg workers, captures artifacts, session ID, and prints required stdout summary", () => {
    const sb = makeSandboxWithDrivers("relay-text-");
    const secret = "TOP_SECRET_BRIEF_TOKEN_994411";
    const briefPath = sb.writeBrief(`Implement demo-app billing.\n${secret}\n`, "billing-task.md");

    const res = runRelaySync(
      [
        "--brief",
        briefPath,
        "--cd",
        sb.workDir,
        "--out-dir",
        sb.outDir,
        "--worker",
        "mock-arg",
        "--title",
        "Billing refactor",
        "--title-ar",
        "تحديث الفواتير",
      ],
      {
        ...sb.env,
        CODEX_THREAD_ID: "codex-orch-1",
        MOCK_WORKER_SESSION_ID: "ses-worker-77",
        MOCK_WORKER_STDOUT: "Billing refactor complete.\n",
        MOCK_WORKER_STDERR: "diagnostic line\n",
      },
    );

    assert.equal(res.status, 0, res.stderr);
    const result = readResult(sb.outDir);
    assert.equal(result.schema, "cli-harness.result.v1");
    assert.equal(result.status, "completed");
    assert.equal(result.reason, null);
    assert.equal(result.exitCode, 0);
    assert.equal(result.workerExitCode, 0);
    assert.equal(result.signal, null);
    assert.equal(result.timeoutReason, null);
    assert.equal(result.finalMessage, "Billing refactor complete.");
    assert.equal(result.sessionId, "ses-worker-77");
    assert.equal(result.workerId, "mock-arg");
    assert.equal(result.touchedFiles, null);
    assert.equal(result.branch, null);
    assert.equal(typeof result.durations.totalMs, "number");
    assert.equal(typeof result.durations.workerMs, "number");

    for (const file of ["brief.txt", "stdout.log", "stderr.log", "worker.log", "result.json"]) {
      assert.equal(fs.existsSync(path.join(sb.outDir, file)), true, `${file} must exist`);
    }
    assert.equal(fs.readFileSync(path.join(sb.outDir, "stdout.log"), "utf8"), "Billing refactor complete.\n");
    assert.equal(fs.readFileSync(path.join(sb.outDir, "stderr.log"), "utf8"), "diagnostic line\n");

    // Final stdout summary requirements.
    assert.match(res.stdout, /completed/);
    assert.match(res.stdout, /mock-arg/);
    assert.match(res.stdout, /--resume ses-worker-77/);
    assert.equal(res.stdout.includes(sb.outDir), true);
    assert.match(res.stdout, /relay never commits/i);

    // Run record never stores brief text.
    const records = readRunRecords(sb.env);
    assert.equal(records.length, 1);
    assert.equal(records[0].raw.includes(secret), false, "brief secret must never appear in run record");
    assert.equal(records[0].record.orchestrator, "codex");
    assert.equal(records[0].record.sessionId, "codex-orch-1");
    assert.equal(records[0].record.status, "completed");
    assert.equal(records[0].record.titleEn, "Billing refactor");
    assert.equal(records[0].record.titleAr, "تحديث الفواتير");
    assert.equal(typeof records[0].record.workerPid, "number");
    assert.equal(typeof records[0].record.spawnedAt, "number");
  });

  it("prefers non-empty lastMessageFile when driver supports it and falls back when empty or unsupported", () => {
    const sb = makeSandboxWithDrivers("relay-lastmsg-");
    const briefPath = sb.writeBrief("Produce final message.\n");

    // 1. Supported & non-empty lastMessageFile wins over JSONL stdout message.
    const out1 = path.join(sb.root, "out-1");
    const customWorker = path.join(sb.root, "lastmsg-worker.mjs");
    fs.writeFileSync(
      customWorker,
      [
        'import fs from "node:fs";',
        "const args = process.argv.slice(2);",
        'const oIdx = args.indexOf("-o");',
        'const outFile = oIdx !== -1 ? args[oIdx + 1] : null;',
        'process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_9" }) + "\\n");',
        'process.stdout.write(JSON.stringify({ type: "text", part: { text: "stdout message" } }) + "\\n");',
        'if (outFile && process.env.TEST_LAST_MSG !== undefined) fs.writeFileSync(outFile, process.env.TEST_LAST_MSG, "utf8");',
      ].join("\n"),
      "utf8",
    );
    sb.installDriver(
      makeMockDriver({
        id: "mock-lastmsg",
        command: customWorker,
        lastMessageArgs: ["-o", "{lastMessageFile}"],
        output: {
          format: "jsonl",
          messages: [{ where: { type: "text" }, path: "part.text" }],
          messageJoin: "last",
          sessionId: { from: "stdout", where: { type: "thread.started" }, path: "thread_id" },
          failure: [],
        },
      }),
    );

    const res1 = runRelaySync(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", out1, "--worker", "mock-lastmsg"],
      { ...sb.env, TEST_LAST_MSG: "  winning message from file  \n" },
    );
    assert.equal(res1.status, 0, res1.stderr);
    const r1 = readResult(out1);
    assert.equal(r1.finalMessage, "winning message from file");
    assert.equal(r1.sessionId, "thr_9");
    assert.equal(r1.paths.lastMessage, path.join(out1, "last-message.txt"));

    // 2. Supported but whitespace-only lastMessageFile falls back to parsed JSONL message.
    const out2 = path.join(sb.root, "out-2");
    const res2 = runRelaySync(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", out2, "--worker", "mock-lastmsg"],
      { ...sb.env, TEST_LAST_MSG: "   \n\t  " },
    );
    assert.equal(res2.status, 0, res2.stderr);
    assert.equal(readResult(out2).finalMessage, "stdout message");

    // A reused output folder must not return the previous run's message.
    const reused = runRelaySync(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", out1, "--worker", "mock-lastmsg"],
      sb.env,
    );
    assert.equal(reused.status, 0, reused.stderr);
    assert.equal(readResult(out1).finalMessage, "stdout message");

    // 3. Driver with lastMessageArgs: null ignores any stray last-message.txt in outDir.
    const out3 = path.join(sb.root, "out-3");
    fs.mkdirSync(out3, { recursive: true });
    fs.writeFileSync(path.join(out3, "last-message.txt"), "stray content", "utf8");
    const res3 = runRelaySync(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", out3, "--worker", "mock-json"],
      { ...sb.env, MOCK_WORKER_MODE: "json", MOCK_WORKER_SESSION_ID: "cl_1" },
    );
    assert.equal(res3.status, 0, res3.stderr);
    const r3 = readResult(out3);
    assert.equal(r3.finalMessage, "mock completed");
    assert.equal(r3.sessionId, "cl_1");
  });

  it("enforces driver failure rules over exit 0, silent_noop in write mode, and non-zero exit codes", () => {
    const sb = makeSandboxWithDrivers("relay-status-");
    sb.initGitRepo();
    const briefPath = sb.writeBrief("Run status rule checks.\n");

    // 1. JSON driver is_error: true with exit 0 -> failed (driver failure beats exit 0).
    const outJsonErr = path.join(sb.root, "out-json-err");
    const jsonErrRes = runRelaySync(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", outJsonErr, "--worker", "mock-json"],
      {
        ...sb.env,
        MOCK_WORKER_EXIT_CODE: "0",
        MOCK_WORKER_STDOUT: `${JSON.stringify({ session_id: "s1", result: "denied", is_error: true })}\n`,
      },
    );
    assert.equal(jsonErrRes.status, 1);
    const rJsonErr = readResult(outJsonErr);
    assert.equal(rJsonErr.status, "failed");
    assert.equal(rJsonErr.reason, "worker_error");
    assert.equal(rJsonErr.workerExitCode, 0);

    // 2. Stderr failure regex beats exit 0.
    const outStderrErr = path.join(sb.root, "out-stderr-err");
    const stderrErrRes = runRelaySync(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", outStderrErr],
      {
        ...sb.env,
        MOCK_WORKER_EXIT_CODE: "0",
        MOCK_WORKER_STDOUT: "partial output\n",
        MOCK_WORKER_STDERR: "PERMISSION_DENIED_TEST while editing\n",
      },
    );
    assert.equal(stderrErrRes.status, 1);
    assert.equal(readResult(outStderrErr).reason, "permission_denied");

    // 3. Exit 0 + empty message + no touched files in write mode -> failed with reason silent_noop.
    const outNoop = path.join(sb.root, "out-noop");
    const noopRes = runRelaySync(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", outNoop],
      { ...sb.env, MOCK_WORKER_MODE: "silent", MOCK_WORKER_EXIT_CODE: "0" },
    );
    assert.equal(noopRes.status, 1);
    const rNoop = readResult(outNoop);
    assert.equal(rNoop.status, "failed");
    assert.equal(rNoop.reason, "silent_noop");
    assert.deepEqual(rNoop.touchedFiles, []);

    // 4. Exit 0 + empty message + touched file in write mode -> completed (not silent_noop).
    const outTouched = path.join(sb.root, "out-touched");
    const touchedRes = runRelaySync(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", outTouched],
      {
        ...sb.env,
        MOCK_WORKER_MODE: "silent",
        MOCK_WORKER_EXIT_CODE: "0",
        MOCK_WORKER_TOUCH_FILES: JSON.stringify(["created.txt"]),
      },
    );
    assert.equal(touchedRes.status, 0, touchedRes.stderr);
    const rTouched = readResult(outTouched);
    assert.equal(rTouched.status, "completed");
    assert.deepEqual(rTouched.touchedFiles, ["created.txt"]);

    // 5. Non-zero worker exit code -> failed with exit 1 and workerExitCode recorded.
    const outFail = path.join(sb.root, "out-fail");
    const failRes = runRelaySync(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", outFail],
      { ...sb.env, MOCK_WORKER_EXIT_CODE: "7", MOCK_WORKER_STDOUT: "failed midway\n" },
    );
    assert.equal(failRes.status, 1);
    const rFail = readResult(outFail);
    assert.equal(rFail.status, "failed");
    assert.equal(rFail.reason, "exit_nonzero");
    assert.equal(rFail.workerExitCode, 7);
  });
});

describe("relay git touchedFiles, worker_unavailable, records, and hostile paths", () => {
  it("computes touchedFiles from git before/after with renames, dirty files, and repo-internal outDir excluded", () => {
    // Unit-check porcelain -z parser with renames, copies, and special characters.
    const samplePorcelain = Buffer.from(
      "R  dest name & %.txt\0src name.txt\0C  copy 'arabic' ملف.txt\0orig.txt\0 M a\0?? new.txt\0",
      "utf8",
    );
    assert.deepEqual(parsePorcelainZ(samplePorcelain), [
      { xy: "R ", path: "dest name & %.txt", origPath: "src name.txt" },
      { xy: "C ", path: "copy 'arabic' ملف.txt", origPath: "orig.txt" },
      { xy: " M", path: "a", origPath: null },
      { xy: "??", path: "new.txt", origPath: null },
    ]);

    const sb = makeSandboxWithDrivers("relay-git-");
    sb.initGitRepo();
    const git = (args) =>
      execFileSync("git", args, { cwd: sb.workDir, encoding: "utf8", windowsHide: true });

    // Seed three tracked files: one stays dirty-untouched, one starts dirty and gets edited, one gets renamed.
    fs.writeFileSync(path.join(sb.workDir, "keep-dirty.txt"), "base\n", "utf8");
    fs.writeFileSync(path.join(sb.workDir, "edit-dirty.txt"), "base\n", "utf8");
    fs.writeFileSync(path.join(sb.workDir, "before-rename.txt"), "rename me\n", "utf8");
    git(["add", "."]);
    git(["commit", "-m", "chore: seed files"]);
    fs.writeFileSync(path.join(sb.workDir, "keep-dirty.txt"), "pre-existing dirty\n", "utf8");
    fs.writeFileSync(path.join(sb.workDir, "edit-dirty.txt"), "pre-existing dirty 1\n", "utf8");

    const mutator = path.join(sb.root, "git-mutator.mjs");
    fs.writeFileSync(
      mutator,
      [
        'import { execFileSync } from "node:child_process";',
        'import fs from "node:fs";',
        'fs.writeFileSync("edit-dirty.txt", "changed by worker\\n", "utf8");',
        'fs.writeFileSync("added.txt", "brand new\\n", "utf8");',
        'execFileSync("git", ["mv", "before-rename.txt", "after-rename.txt"], { windowsHide: true });',
        'process.stdout.write("mutated\\n");',
      ].join("\n"),
      "utf8",
    );
    sb.installDriver(makeMockDriver({ id: "mock-git-mut", command: mutator }));
    const briefPath = sb.writeBrief("Apply git edits.\n");

    // Put --out-dir inside the repo to prove relay artifacts are excluded from touchedFiles.
    const internalOutDir = path.join(sb.workDir, "relay-artifacts");
    const res = runRelaySync(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", internalOutDir, "--worker", "mock-git-mut"],
      sb.env,
    );
    assert.equal(res.status, 0, res.stderr);
    const result = readResult(internalOutDir);
    assert.equal(result.branch, "main");
    assert.deepEqual(result.touchedFiles, [
      "added.txt",
      "after-rename.txt",
      "before-rename.txt",
      "edit-dirty.txt",
    ]);
  });

  it("exits 4 with status worker_unavailable and leaves no running record when worker binary is missing", () => {
    const sb = makeSandboxWithDrivers("relay-unavail-");
    sb.installDriver(
      makeMockDriver({
        id: "mock-missing",
        command: "nonexistent-worker-binary-9999",
      }),
    );
    const briefPath = sb.writeBrief("Dispatch to missing worker.\n");

    const res = runRelaySync(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", sb.outDir, "--worker", "mock-missing"],
      sb.env,
    );
    assert.equal(res.status, 4);
    const result = readResult(sb.outDir);
    assert.equal(result.status, "worker_unavailable");
    assert.equal(result.exitCode, 4);
    assert.deepEqual(listRunFiles(sb.env), [], "missing worker must leave no running record in runs/");
  });

  it("reports a command line the system refuses as a failed run and closes its record", { skip: process.platform !== "win32" }, () => {
    const sb = makeSandboxWithDrivers("relay-longcmd-");
    // Each quote is escaped, so the command line passes the 32,767-character Windows limit.
    const briefPath = sb.writeBrief('"'.repeat(29_000));
    const res = runRelaySync(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", sb.outDir, "--worker", "mock-arg"],
      sb.env,
    );
    assert.equal(res.status, 1, res.stderr);
    assert.equal(readResult(sb.outDir).reason, "spawn_error");
    assert.equal(readRunRecords(sb.env)[0].record.status, "failed");
  });

  it("finishes the run when the reader of its output closes early", async () => {
    const sb = makeSandboxWithDrivers("relay-epipe-");
    const child = spawnRelay(
      ["--brief", sb.writeBrief("Keep going.\n"), "--cd", sb.workDir, "--out-dir", sb.outDir],
      { ...sb.env, MOCK_WORKER_DELAY_MS: "300", MOCK_WORKER_STDOUT: "done\n", MOCK_WORKER_STDERR: "note\n".repeat(20_000) },
    );
    sb.trackPid(child.pid);
    child.stdout.destroy();
    child.stderr.destroy();
    const code = await new Promise((resolve) => child.once("exit", resolve));
    assert.equal(code, 0);
    assert.equal(readResult(sb.outDir).status, "completed");
    assert.equal(readRunRecords(sb.env)[0].record.status, "completed");
  });

  it("records paired relay/worker StartId+CreatedAt from process table and handles unwritable runs/ with 12h ceiling", async () => {
    // Pure unit checks for atomic StartId/CreatedAt pair semantics & 12h ceiling calculation.
    const partialMap = new Map([
      [100, { pid: 100, parentPid: 1, name: "node", startId: 5000, createdAt: null }],
      [200, { pid: 200, parentPid: 100, name: "worker", startId: null, createdAt: 1_700_000_000_000 }],
    ]);
    assert.deepEqual(
      extractIdentityPatch(partialMap, { relayPid: 100, workerPid: 200, childAlive: true }),
      {},
      "must store neither StartId nor CreatedAt when one half is missing",
    );

    const mismatchedParentMap = new Map([
      [100, { pid: 100, parentPid: 1, name: "node", startId: 5000, createdAt: 1_700_000_000_100 }],
      [200, { pid: 200, parentPid: 999, name: "other", startId: 6000, createdAt: 1_700_000_000_200 }],
    ]);
    assert.deepEqual(
      extractIdentityPatch(mismatchedParentMap, { relayPid: 100, workerPid: 200, childAlive: true }),
      { relayStartId: 5000, relayCreatedAt: 1_700_000_000_100 },
      "must ignore mismatched worker parentPid while keeping valid relay pair",
    );
    assert.deepEqual(
      extractIdentityPatch(
        new Map([
          [100, { pid: 100, parentPid: 1, name: "node", startId: 5000, createdAt: 1_700_000_000_100 }],
          [200, { pid: 200, parentPid: 100, name: "worker", startId: 6000, createdAt: 1_700_000_000_200 }],
        ]),
        { relayPid: 100, workerPid: 200, childAlive: false },
      ),
      { relayStartId: 5000, relayCreatedAt: 1_700_000_000_100 },
      "must not record worker identity once child has exited",
    );

    assert.deepEqual(resolveEffectiveHardTimeoutMs(null, true), {
      effectiveHardTimeoutMs: null,
      untrackedCeiling: false,
    });
    assert.deepEqual(resolveEffectiveHardTimeoutMs(null, false), {
      effectiveHardTimeoutMs: UNTRACKED_CEILING_MS,
      untrackedCeiling: true,
    });
    assert.deepEqual(resolveEffectiveHardTimeoutMs(60_000, false), {
      effectiveHardTimeoutMs: 60_000,
      untrackedCeiling: false,
    });
    assert.deepEqual(resolveEffectiveHardTimeoutMs(UNTRACKED_CEILING_MS + 60_000, false), {
      effectiveHardTimeoutMs: UNTRACKED_CEILING_MS,
      untrackedCeiling: true,
    });

    // Live run: verify workerPid/spawnedAt and async StartId/CreatedAt pairs populate while running.
    const sb = makeSandboxWithDrivers("relay-ident-");
    const stopFile = path.join(sb.root, "stop-ident.txt");
    const holdWorker = path.join(sb.root, "hold-ident-worker.mjs");
    fs.writeFileSync(
      holdWorker,
      [
        'import fs from "node:fs";',
        `const stopFile = ${JSON.stringify(stopFile)};`,
        "const deadline = Date.now() + 15_000;",
        "const timer = setInterval(() => {",
        "  if (fs.existsSync(stopFile) || Date.now() > deadline) {",
        "    clearInterval(timer);",
        '    process.stdout.write("identity verified\\n");',
        "    process.exit(0);",
        "  }",
        "}, 30);",
      ].join("\n"),
      "utf8",
    );
    sb.installDriver(makeMockDriver({ id: "mock-hold-ident", command: holdWorker }));
    const briefPath = sb.writeBrief("Check live record identity.\n");
    const child = spawnRelay(
      ["--brief", briefPath, "--cd", sb.workDir, "--out-dir", sb.outDir, "--worker", "mock-hold-ident"],
      sb.env,
    );
    sb.trackPid(child.pid);
    const exitPromise = new Promise((resolve) => child.once("close", (code) => resolve(code)));

    const liveRec = await waitFor(() => {
      const recs = readRunRecords(sb.env);
      if (recs.length !== 1) return null;
      const r = recs[0].record;
      if (
        typeof r.workerPid === "number" &&
        typeof r.spawnedAt === "number" &&
        typeof r.relayStartId === "number" &&
        typeof r.relayCreatedAt === "number" &&
        typeof r.workerStartId === "number" &&
        typeof r.workerCreatedAt === "number"
      ) {
        return r;
      }
      return null;
    }, 15_000);
    sb.trackPid(liveRec.workerPid);
    assert.equal(liveRec.status, "running");
    assert.equal(liveRec.relayPid, child.pid);
    fs.writeFileSync(stopFile, "done\n", "utf8");
    assert.equal(await exitPromise, 0);
    const finishedRec = readRunRecords(sb.env)[0].record;
    assert.equal(finishedRec.status, "completed");
    assert.equal(finishedRec.workerStartId, liveRec.workerStartId);
    assert.equal(finishedRec.relayStartId, liveRec.relayStartId);

    // Unwritable runs/ (blocked by file): continues with warning and 12h ceiling.
    const sbBlocked = makeSandboxWithDrivers("relay-unwritable-");
    fs.writeFileSync(harnessPaths(sbBlocked.env).runs, "blocking-file", "utf8");
    const blockedBrief = sbBlocked.writeBrief("Run despite unwritable runs.\n");
    const blockedRes = runRelaySync(
      ["--brief", blockedBrief, "--cd", sbBlocked.workDir, "--out-dir", sbBlocked.outDir],
      { ...sbBlocked.env, MOCK_WORKER_STDOUT: "still completed\n" },
    );
    assert.equal(blockedRes.status, 0, blockedRes.stderr);
    assert.match(blockedRes.stderr, /warning:.*run record/i);
    assert.match(blockedRes.stderr, /12h/i);
    assert.equal(readResult(sbBlocked.outDir).status, "completed");

    // Default --out-dir under blocked runs/ falls back to temp folder cleanly.
    const fallbackRes = runRelaySync(
      ["--brief", blockedBrief, "--cd", sbBlocked.workDir],
      { ...sbBlocked.env, MOCK_WORKER_STDOUT: "fallback dir ok\n" },
    );
    assert.equal(fallbackRes.status, 0, fallbackRes.stderr);
    assert.match(fallbackRes.stderr, /warning:.*default output folder/i);
    const outMatch = /^output:\s*(.+)$/m.exec(fallbackRes.stdout);
    assert.ok(outMatch);
    const fallbackOutDir = outMatch[1].trim();
    assert.equal(readResult(fallbackOutDir).status, "completed");
    fs.rmSync(fallbackOutDir, { recursive: true, force: true });
  });

  it("handles hostile paths (spaces, &, %, quotes, Arabic) and concurrent relays in one home", async () => {
    const sb = makeSandboxWithDrivers("relay-hostile-");
    const hostileName = "acme & demo % 'shop' متجر";
    const hostileWorkDir = path.join(sb.root, hostileName);
    const hostileOutDir = path.join(sb.root, `out ${hostileName}`);
    fs.mkdirSync(hostileWorkDir, { recursive: true });
    sb.initGitRepo(hostileWorkDir);
    const hostileBrief = sb.writeBrief("Hostile path test.\n", `${hostileName}/brief & %.txt`);

    const hostileRes = runRelaySync(
      [
        "--brief",
        hostileBrief,
        "--cd",
        hostileWorkDir,
        "--out-dir",
        hostileOutDir,
        "--title",
        "Fix 'quotes' & 100%",
        "--title-ar",
        "اختبار مسار عربي",
      ],
      {
        ...sb.env,
        MOCK_WORKER_STDOUT: "hostile ok\n",
        MOCK_WORKER_TOUCH_FILES: JSON.stringify(["sub & dir/ملف 'اختبار' %.txt"]),
      },
    );
    assert.equal(hostileRes.status, 0, hostileRes.stderr);
    const hostileResult = readResult(hostileOutDir);
    assert.equal(hostileResult.status, "completed");
    assert.deepEqual(hostileResult.touchedFiles, ["sub & dir/ملف 'اختبار' %.txt"]);

    // Concurrent relays in one harnessHome with default runs/<runId>/ output folders.
    const sbConc = makeSandboxWithDrivers("relay-conc-");
    const brief1 = sbConc.writeBrief("Concurrent task one.\n", "task-1.txt");
    const brief2 = sbConc.writeBrief("Concurrent task two.\n", "task-2.txt");

    const runOne = (brief, label) =>
      new Promise((resolve) => {
        const proc = spawnRelay(
          ["--brief", brief, "--cd", sbConc.workDir, "--title", label],
          { ...sbConc.env, MOCK_WORKER_DELAY_MS: "250", MOCK_WORKER_STDOUT: `${label} done\n` },
        );
        sbConc.trackPid(proc.pid);
        let stdout = "";
        let stderr = "";
        proc.stdout.on("data", (c) => { stdout += c; });
        proc.stderr.on("data", (c) => { stderr += c; });
        proc.once("close", (code) => resolve({ code, stdout, stderr }));
      });

    const [rA, rB] = await Promise.all([runOne(brief1, "alpha"), runOne(brief2, "beta")]);
    assert.equal(rA.code, 0, rA.stderr);
    assert.equal(rB.code, 0, rB.stderr);

    const records = readRunRecords(sbConc.env);
    assert.equal(records.length, 2);
    assert.notEqual(records[0].record.runId, records[1].record.runId);
    for (const { record } of records) {
      assert.equal(record.status, "completed");
      assert.equal(record.outDir, path.join(harnessPaths(sbConc.env).runs, record.runId));
      assert.equal(readResult(record.outDir).status, "completed");
    }
  });
});
