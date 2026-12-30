import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { writeFileAtomic } from "../../lib/json-store.mjs";
import {
  detectSession,
  isNestedWorker,
  loadOrchestrators,
} from "../../lib/orchestrators.mjs";

const tempDirs = [];

function makeTempUserHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-harness-orch-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("lib/orchestrators.mjs adapters, priority detection, and nested worker guard", () => {
  it("loads all four adapters ordered by sessionEnvPriority descending with required metadata", () => {
    const adapters = loadOrchestrators();
    assert.deepEqual(
      adapters.map((adapter) => adapter.id),
      ["codex", "claude-code", "opencode", "generic"],
    );

    const byId = new Map(adapters.map((adapter) => [adapter.id, adapter]));
    assert.equal(byId.get("codex").nestedWorkerCheck, "codex-rollout");
    assert.equal(byId.get("codex").ruleBlocks.length, 1);
    assert.equal(byId.get("codex").ruleBlocks[0].comment, "#");
    assert.equal(byId.get("generic").instructionFile, null);
    assert.equal(byId.get("generic").badge.label, "Custom");
  });

  it("loads and validates orchestrator adapters from a custom directory", () => {
    const tmpDir = makeTempUserHome();
    const env = { CLI_HARNESS_TEST: "1" };
    const customDir = path.join(tmpDir, "orchestrators");
    writeFileAtomic(
      path.join(customDir, "acme-agent", "adapter.json"),
      `${JSON.stringify({
        schema: "cli-harness.orchestrator.v1",
        id: "acme-agent",
        displayName: "Acme Agent",
        badge: { label: "Acme", color: "#123456" },
        instructionFile: "{userHome}/.acme/AGENT.md",
        skillsDir: null,
        ruleBlocks: [],
        sessionEnv: ["ACME_SESSION_ID"],
        sessionEnvPriority: 5,
        nestedWorkerCheck: null,
        maxBytes: 4096,
      })}\n`,
      { env },
    );

    const loaded = loadOrchestrators(customDir);
    assert.deepEqual(loaded.map((entry) => entry.id), ["acme-agent"]);
    assert.equal(loaded[0].maxBytes, 4096);

    writeFileAtomic(
      path.join(customDir, "bad-agent", "adapter.json"),
      `${JSON.stringify({ schema: "cli-harness.orchestrator.v1", id: "mismatch" })}\n`,
      { env },
    );
    assert.throws(() => loadOrchestrators(customDir), /id must match directory/);
  });

  it("detects sessions strictly by adapter priority (codex > claude-code > opencode)", () => {
    const adapters = loadOrchestrators();

    assert.equal(detectSession({}, adapters), null);
    assert.equal(detectSession({ CLAUDE_CODE_SESSION_ID: "   " }, adapters), null);

    assert.deepEqual(
      detectSession(
        {
          CODEX_THREAD_ID: "thr-1",
          CODEX_SESSION_ID: "sess-2",
          CLAUDE_CODE_SESSION_ID: "cl-3",
          OPENCODE_SESSION_ID: "oc-4",
        },
        adapters,
      ),
      { orchestrator: "codex", sessionId: "thr-1" },
    );

    assert.deepEqual(
      detectSession(
        {
          CODEX_THREAD_ID: "  ",
          CODEX_SESSION_ID: "sess-2",
          CLAUDE_CODE_SESSION_ID: "cl-3",
        },
        adapters,
      ),
      { orchestrator: "codex", sessionId: "sess-2" },
    );

    assert.deepEqual(
      detectSession({ CLAUDE_CODE_SESSION_ID: " cl-3 ", OPENCODE_SESSION_ID: "oc-4" }, adapters),
      { orchestrator: "claude-code", sessionId: "cl-3" },
    );

    assert.deepEqual(
      detectSession({ OPENCODE_SESSION_ID: "oc-4" }, adapters),
      { orchestrator: "opencode", sessionId: "oc-4" },
    );
  });

  it("detects nested workers from CLI_HARNESS_WORKER and isolated codex rollout metadata", () => {
    const adapters = loadOrchestrators();
    const fakeHome = makeTempUserHome();
    const baseEnv = { CLI_HARNESS_TEST: "1", CLI_HARNESS_USER_HOME: fakeHome };

    assert.equal(isNestedWorker({ ...baseEnv, CLI_HARNESS_WORKER: "1" }, adapters), true);
    assert.equal(isNestedWorker({ ...baseEnv, CLI_HARNESS_WORKER: "true" }, adapters), true);
    assert.equal(isNestedWorker({ ...baseEnv, CLI_HARNESS_WORKER: "0" }, adapters), false);
    assert.equal(isNestedWorker({ ...baseEnv, CLI_HARNESS_WORKER: "false" }, adapters), false);
    assert.equal(isNestedWorker(baseEnv, adapters), false);

    // Direct originator === "codex_exec" inside nested date folder under temp home.
    const sessionsDir = path.join(fakeHome, ".codex", "sessions", "2026", "12", "30");
    writeFileAtomic(
      path.join(sessionsDir, "rollout-2026-thread-exec-1.jsonl"),
      `${JSON.stringify({ originator: "codex_exec" })}\n{"type":"msg"}\n`,
      { env: baseEnv },
    );
    assert.equal(
      isNestedWorker({ ...baseEnv, CODEX_THREAD_ID: "thread-exec-1" }, adapters),
      true,
    );

    // Nested payload.originator === "codex_exec".
    writeFileAtomic(
      path.join(sessionsDir, "rollout-2026-thread-exec-2.jsonl"),
      `${JSON.stringify({ payload: { originator: "codex_exec" } })}\n`,
      { env: baseEnv },
    );
    assert.equal(
      isNestedWorker({ ...baseEnv, CODEX_THREAD_ID: "thread-exec-2" }, adapters),
      true,
    );

    // Interactive session, corrupt JSON, missing file, and traversal thread ID must return false.
    writeFileAtomic(
      path.join(sessionsDir, "rollout-2026-thread-interactive.jsonl"),
      `${JSON.stringify({ payload: { originator: "codex_cli_rs" } })}\n`,
      { env: baseEnv },
    );
    writeFileAtomic(
      path.join(sessionsDir, "rollout-2026-thread-corrupt.jsonl"),
      "{not valid json\n",
      { env: baseEnv },
    );

    assert.equal(isNestedWorker({ ...baseEnv, CODEX_THREAD_ID: "thread-interactive" }, adapters), false);
    assert.equal(isNestedWorker({ ...baseEnv, CODEX_THREAD_ID: "thread-corrupt" }, adapters), false);
    assert.equal(isNestedWorker({ ...baseEnv, CODEX_THREAD_ID: "thread-missing" }, adapters), false);
    assert.equal(isNestedWorker({ ...baseEnv, CODEX_THREAD_ID: "../escape" }, adapters), false);
  });
});
