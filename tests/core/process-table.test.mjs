import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, it } from "node:test";

import {
  collectDescendants,
  currentHostId,
  parseCimJson,
  parseLinuxStat,
  parsePs,
  queryProcesses,
  sameProcess,
  terminateTree,
} from "../../lib/process-table.mjs";
import { querySingleProcess } from "../../live-board/lib/server-state.mjs";

function buildProcMap(entries) {
  const map = new Map();
  for (const entry of entries) {
    map.set(entry.pid, {
      parentPid: 1,
      pgid: null,
      name: "worker",
      startId: entry.createdAt ?? 1000,
      createdAt: entry.createdAt ?? 1000,
      commandLine: null,
      workingSet: 4096,
      ...entry,
    });
  }
  return map;
}

describe("lib/process-table.mjs pure platform parsers", () => {
  it("parseLinuxStat parses after the LAST ')' even when comm contains spaces and parentheses", () => {
    const statLine =
      "4242 (my (weird) worker) S 1001 4242 1001 0 -1 4194304 10 0 0 0 5 2 0 0 20 0 4 0 987654 12345678 512 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0";
    const parsed = parseLinuxStat(statLine, {
      bootTimeMs: 1_700_000_000_000,
      ticksPerSecond: 100,
      pageSize: 4096,
      commandLine: "/usr/bin/node worker.mjs",
    });

    assert.deepEqual(parsed, {
      pid: 4242,
      parentPid: 1001,
      pgid: 4242,
      name: "my (weird) worker",
      state: "S",
      startId: 987654,
      createdAt: 1_700_009_876_540,
      commandLine: "/usr/bin/node worker.mjs",
      workingSet: 512 * 4096,
    });

    assert.equal(parseLinuxStat(""), null);
    assert.equal(parseLinuxStat("123 (truncated) S 1 1"), null);
    assert.equal(parseLinuxStat("notpid (node) S 1 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 100 0 10"), null);
  });

  it("parsePs parses macOS LC_ALL=C TZ=UTC ps output (with and without pgid) and spaces in comm", () => {
    const sample5Col = [
      "  1001     1 Tue Dec 30 09:15:42 2026  16384 /usr/local/bin/node",
      "  2002  1001 Tue Dec 30 09:15:43 2026  32768 /Applications/My Tool.app/Contents/MacOS/My Tool",
    ].join("\n");
    const map5 = parsePs(sample5Col);
    assert.ok(map5 instanceof Map);
    assert.equal(map5.size, 2);

    const expectedMs = Date.UTC(2026, 11, 30, 9, 15, 42);
    assert.deepEqual(map5.get(1001), {
      pid: 1001,
      parentPid: 1,
      pgid: null,
      name: "node",
      startId: expectedMs,
      createdAt: expectedMs,
      commandLine: null,
      workingSet: 16384 * 1024,
    });
    assert.equal(map5.get(2002).name, "My Tool");
    assert.equal(map5.get(2002).startId, expectedMs + 1000);

    const sample6Col = "  3003  1001  3003 Tue Dec 30 09:15:44 2026   4096 /usr/bin/worker\n";
    const map6 = parsePs(sample6Col);
    assert.equal(map6.get(3003).pgid, 3003);
    assert.equal(map6.get(3003).startId, expectedMs + 2000);

    assert.equal(parsePs(""), null);
    assert.equal(parsePs("PID PPID LSTART RSS COMM\n"), null);
  });

  it("parseCimJson parses single-row, multi-row, /Date(ms)/, ISO-8601, and null CreationDate payloads", () => {
    const single = JSON.stringify({
      ProcessId: 4001,
      ParentProcessId: 100,
      Name: "node.exe",
      CreationDate: "/Date(1798622268759)/",
      WorkingSetSize: 65536,
      CommandLine: '"C:\\Program Files\\nodejs\\node.exe" worker.mjs',
    });
    const singleMap = parseCimJson(single);
    assert.ok(singleMap instanceof Map);
    assert.deepEqual(singleMap.get(4001), {
      pid: 4001,
      parentPid: 100,
      pgid: null,
      name: "node.exe",
      startId: 1798622268759,
      createdAt: 1798622268759,
      commandLine: '"C:\\Program Files\\nodejs\\node.exe" worker.mjs',
      workingSet: 65536,
    });

    const multi = JSON.stringify([
      {
        ProcessId: 0,
        ParentProcessId: 0,
        Name: "System Idle Process",
        CreationDate: null,
        WorkingSetSize: 8192,
        CommandLine: null,
      },
      {
        ProcessId: 5002,
        ParentProcessId: 4001,
        Name: "helper.exe",
        CreationDate: "2026-12-30T09:15:42.500Z",
        WorkingSetSize: 4096,
        CommandLine: "helper.exe --run",
      },
      {
        ProcessId: 5003,
        ParentProcessId: 4001,
        Name: "offset.exe",
        CreationDate: "/Date(1798622269000+0200)/",
        WorkingSetSize: 1024,
        CommandLine: null,
      },
    ]);
    const multiMap = parseCimJson(multi);
    assert.equal(multiMap.get(0).startId, null);
    assert.equal(multiMap.get(5002).startId, Date.parse("2026-12-30T09:15:42.500Z"));
    assert.equal(multiMap.get(5003).startId, 1798622269000);

    assert.equal(parseCimJson(""), null);
    assert.equal(parseCimJson("{broken"), null);
    assert.equal(parseCimJson("[]"), null);
  });
});

describe("lib/process-table.mjs identity, descendants, proof-gated termination, and live query", () => {
  it("sameProcess compares PID and exact startId regardless of process name changes", () => {
    const entry = { pid: 2001, name: "renamed-worker", startId: 987654 };
    assert.equal(sameProcess(entry, { pid: 2001, name: "original-worker", startId: 987654 }), true);
    assert.equal(sameProcess(entry, { pid: 2001, name: "renamed-worker", startId: 987655 }), false);
    assert.equal(sameProcess(entry, { pid: 2002, name: "renamed-worker", startId: 987654 }), false);
    assert.equal(sameProcess({ pid: 2001, startId: null }, { pid: 2001, startId: null }), false);
  });

  it("collectDescendants walks verified parent chain plus environ runId matches while skipping older/foreign PIDs", () => {
    const procs = buildProcMap([
      { pid: 2001, parentPid: 1001, startId: 1000, createdAt: 1000 },
      { pid: 2002, parentPid: 2001, startId: 1100, createdAt: 1100 },
      { pid: 2003, parentPid: 2002, startId: 1200, createdAt: 1200 },
      // Older process whose parentPid happens to equal 2001 from historical PID reuse.
      { pid: 9001, parentPid: 2001, startId: 500, createdAt: 500 },
      // Reparented helper (parentPid = 1) whose Linux environ carries CLI_HARNESS_RUN_ID.
      { pid: 3001, parentPid: 1, startId: 1300, createdAt: 1300, environ: "PATH=/bin\0CLI_HARNESS_RUN_ID=run-42\0" },
      // Child of reparented helper.
      { pid: 3002, parentPid: 3001, startId: 1400, createdAt: 1400 },
      // Process belonging to another run.
      { pid: 4001, parentPid: 1, startId: 1350, createdAt: 1350, environ: "CLI_HARNESS_RUN_ID=run-other\0" },
    ]);

    const found = collectDescendants({ pid: 2001, startId: 1000 }, procs, { runId: "run-42" });
    assert.deepEqual(
      found.map((proc) => proc.pid),
      [2002, 2003, 3001, 3002],
    );

    // Mismatched root identity returns empty immediately.
    assert.deepEqual(collectDescendants({ pid: 2001, startId: 9999 }, procs, { runId: "run-42" }), []);
  });

  it("terminateTree requires positive proof on 1-second systems (macOS) to defeat same-second PID reuse", async () => {
    const sameSecond = Date.UTC(2026, 11, 30, 9, 15, 42);
    const rootIdentity = { pid: 4242, startId: sameSecond };

    // 1. Same-second PID reuse: unrelated process with same PID and startId, pgid != pid, unrelated commandLine.
    const reusedProcs = buildProcMap([
      {
        pid: 4242,
        parentPid: 1,
        pgid: 1,
        name: "unrelated-daemon",
        startId: sameSecond,
        createdAt: sameSecond,
        commandLine: "unrelated-daemon --config /tmp/out-10/cfg",
      },
    ]);
    const killedReused = [];
    const refused = await terminateTree(rootIdentity, reusedProcs, {
      runId: "run-1",
      outDir: "/tmp/out-1",
      platform: "darwin",
      terminate: (pid) => killedReused.push(pid),
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.refused, true);
    assert.equal(refused.reason, "proof_missing");
    assert.deepEqual(killedReused, []);

    // 2. Positive proof via pgid === workerPid on macOS kills children first, then root.
    const provenByPgid = buildProcMap([
      { pid: 4242, parentPid: 1, pgid: 4242, name: "renamed-worker", startId: sameSecond, createdAt: sameSecond },
      { pid: 4243, parentPid: 4242, pgid: 4242, name: "helper", startId: sameSecond, createdAt: sameSecond },
    ]);
    const killedPgid = [];
    const pgidRes = await terminateTree(rootIdentity, provenByPgid, {
      runId: "run-1",
      outDir: "/tmp/out-1",
      platform: "darwin",
      terminate: (pid) => killedPgid.push(pid),
    });
    assert.equal(pgidRes.ok, true);
    assert.deepEqual(killedPgid, [4243, 4242]);

    // 3. Positive proof via outDir boundary match on commandLine.
    const provenByOutDir = buildProcMap([
      {
        pid: 4242,
        parentPid: 1,
        pgid: 100,
        startId: sameSecond,
        createdAt: sameSecond,
        commandLine: 'worker --log-file "/tmp/out-1/worker.log"',
      },
    ]);
    const killedOutDir = [];
    const outDirRes = await terminateTree(rootIdentity, provenByOutDir, {
      runId: "run-1",
      outDir: "/tmp/out-1",
      platform: "darwin",
      terminate: (pid) => killedOutDir.push(pid),
    });
    assert.equal(outDirRes.ok, true);
    assert.deepEqual(killedOutDir, [4242]);

    // 4. Contradicting CLI_HARNESS_RUN_ID in environ always refuses even on non-darwin platforms.
    const wrongRunProcs = buildProcMap([
      {
        pid: 4242,
        parentPid: 1,
        pgid: 4242,
        startId: sameSecond,
        createdAt: sameSecond,
        environ: "CLI_HARNESS_RUN_ID=run-different\0",
      },
    ]);
    const killedWrongRun = [];
    const mismatchRes = await terminateTree(rootIdentity, wrongRunProcs, {
      runId: "run-1",
      platform: "linux",
      terminate: (pid) => killedWrongRun.push(pid),
    });
    assert.equal(mismatchRes.refused, true);
    assert.equal(mismatchRes.reason, "run_id_mismatch");
    assert.deepEqual(killedWrongRun, []);

    // 5. Prefix run-1 must not match run-10 in commandLine, and self PID is always protected.
    const prefixCollision = buildProcMap([
      { pid: 4242, parentPid: 1, pgid: 1, startId: sameSecond, createdAt: sameSecond, commandLine: "worker --id=run-10" },
    ]);
    const prefixRes = await terminateTree(rootIdentity, prefixCollision, {
      runId: "run-1",
      platform: "darwin",
      terminate: () => assert.fail("must not kill on prefix collision"),
    });
    assert.equal(prefixRes.refused, true);
    assert.equal(prefixRes.reason, "proof_missing");

    const selfProcs = buildProcMap([{ pid: process.pid, startId: sameSecond, pgid: process.pid }]);
    const selfRes = await terminateTree({ pid: process.pid, startId: sameSecond }, selfProcs, {
      runId: "run-1",
      terminate: () => assert.fail("must never terminate self"),
    });
    assert.equal(selfRes.refused, true);
    assert.equal(selfRes.reason, "self_protected");
  });

  it("reads the process list while a command line contains bullets, curly quotes, arrows, or Arabic", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)", "\u2022 \u201cbrief\u201d \u2192 \u0646\u0635"], {
      stdio: "ignore",
      windowsHide: true,
    });
    await once(child, "spawn");
    try {
      const [all, single] = await Promise.all([queryProcesses({ fresh: true }), querySingleProcess(child.pid)]);

      assert.ok(all instanceof Map, "one command line must not make the whole list unreadable");
      assert.equal(sameProcess(all.get(child.pid), single), true);
      assert.match(all.get(child.pid).commandLine, /brief/);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("queries the live OS process table including current Node process and produces stable hostId", async () => {
    const hostA = currentHostId();
    const hostB = currentHostId();
    assert.equal(typeof hostA, "string");
    assert.ok(hostA.startsWith(`${process.platform}:`));
    assert.equal(hostA, hostB);

    const [snapA, snapB] = await Promise.all([queryProcesses(), queryProcesses()]);
    assert.ok(snapA instanceof Map);
    assert.equal(snapA, snapB, "concurrent default queryProcesses calls share in-flight snapshot");

    const self = snapA.get(process.pid);
    assert.ok(self, "snapshot must contain current Node process");
    assert.equal(typeof self.startId, "number");
    assert.equal(sameProcess(self, { pid: process.pid, startId: self.startId }), true);
  });
});
