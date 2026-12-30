import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { loadDriver } from "../../lib/worker-driver.mjs";
import { createOutputParser } from "../../lib/worker-output.mjs";

describe("lib/worker-output.mjs structured and text parsing", () => {
  it("parses OpenCode JSONL chunks split across multibyte UTF-8 boundaries", () => {
    const parser = createOutputParser(loadDriver("opencode"));
    const line1 = `${JSON.stringify({ type: "text", sessionID: "ses_demo_1", part: { text: "مرحبا بالعالم" } })}\n`;
    const line2 = `${JSON.stringify({ type: "text", sessionID: "ses_demo_1", part: { text: "Done." } })}\n`;
    const buf = Buffer.from(line1 + line2, "utf8");

    // Split right in the middle of multibyte Arabic UTF-8 sequences.
    for (let offset = 0; offset < buf.length; offset += 7) {
      parser.pushStdout(buf.subarray(offset, offset + 7));
    }

    const summary = parser.finish();
    assert.equal(summary.sessionId, "ses_demo_1");
    assert.equal(summary.finalMessage, "مرحبا بالعالم\nDone.");
    assert.equal(summary.failure, null);
    assert.deepEqual(parser.finish(), summary, "finish() must be idempotent");
  });

  it("parses Codex JSONL: takes last agent_message, ignores warning errors, flags real errors", () => {
    const codexDriver = loadDriver("codex");

    const okParser = createOutputParser(codexDriver);
    okParser.pushStdout(
      [
        JSON.stringify({ type: "thread.started", thread_id: "thr_acme_42" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Checking files..." } }),
        JSON.stringify({ type: "item.completed", item: { type: "error", severity: "warning", message: "deprecated flag" } }),
        JSON.stringify({ type: "error", severity: "warning", message: "minor warning" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "All tests pass." } }),
      ].join("\n") + "\n",
    );
    const okSummary = okParser.finish();
    assert.equal(okSummary.sessionId, "thr_acme_42");
    assert.equal(okSummary.finalMessage, "All tests pass.");
    assert.equal(okSummary.failure, null);

    const failParser = createOutputParser(codexDriver);
    failParser.pushStdout(
      JSON.stringify({ type: "item.completed", item: { type: "error", severity: "error", message: "fatal" } }) + "\n",
    );
    const failSummary = failParser.finish();
    assert.deepEqual(failSummary.failure, {
      status: "failed",
      reason: "worker_error",
      stream: "stdout",
      match: null,
    });
  });

  it("parses Claude single-object JSON output including is_error failure", () => {
    const claudeDriver = loadDriver("claude");

    const okParser = createOutputParser(claudeDriver);
    okParser.pushStdout(JSON.stringify({ session_id: "cl_123", result: "Implemented endpoint.", is_error: false }));
    assert.deepEqual(okParser.finish(), {
      finalMessage: "Implemented endpoint.",
      sessionId: "cl_123",
      failure: null,
    });

    const errParser = createOutputParser(claudeDriver);
    errParser.pushStdout(JSON.stringify({ session_id: "cl_124", result: "Tool failed.", is_error: true }));
    const errSummary = errParser.finish();
    assert.equal(errSummary.sessionId, "cl_124");
    assert.equal(errSummary.failure?.reason, "worker_error");

    const noisyParser = createOutputParser(claudeDriver);
    noisyParser.pushStdout('hook: formatting done\n{"session_id":"cl_125","result":"Denied.","is_error":true}\n{not json}\n');
    const noisySummary = noisyParser.finish();
    assert.equal(noisySummary.sessionId, "cl_125");
    assert.equal(noisySummary.failure?.reason, "worker_error");
  });

  it("parses text stdout, log session ID, and stderr permission denial for agy driver", () => {
    const parser = createOutputParser(loadDriver("agy"));
    parser.pushStdout("Final report from demo-app.\n");
    parser.pushLog("I1230 10:00:00.000 123 main.go:1] Print mode: conversation=abc123-def456\n");
    parser.pushStderr(
      'no output produced — a tool required the "write_file" permission that headless mode cannot prompt for, so it was auto-denied\n',
    );

    const summary = parser.finish();
    assert.equal(summary.finalMessage, "Final report from demo-app.");
    assert.equal(summary.sessionId, "abc123-def456");
    assert.equal(summary.failure?.status, "failed");
    assert.equal(summary.failure?.reason, "permission_denied");
    assert.equal(summary.failure?.stream, "stderr");
  });

  it("bounds memory to 256 KB tail for text output and safely skips >4 MB JSONL lines", () => {
    const textParser = createOutputParser(loadDriver("agy"));
    const block = "A".repeat(64 * 1024);
    for (let index = 0; index < 8; index += 1) {
      textParser.pushStdout(block);
    }
    textParser.pushStdout("TAIL-MARKER");
    const textSummary = textParser.finish();
    assert.ok(Buffer.byteLength(textSummary.finalMessage, "utf8") <= 256 * 1024);
    assert.equal(textSummary.finalMessage.endsWith("TAIL-MARKER"), true);

    const jsonlParser = createOutputParser(loadDriver("opencode"));
    const hugeChunk = Buffer.alloc(1024 * 1024, "x");
    for (let index = 0; index < 5; index += 1) {
      jsonlParser.pushStdout(hugeChunk);
    }
    jsonlParser.pushStdout(
      `\n${JSON.stringify({ type: "text", sessionID: "ses_after_huge", part: { text: "recovered" } })}\n`,
    );
    const jsonlSummary = jsonlParser.finish();
    assert.equal(jsonlSummary.sessionId, "ses_after_huge");
    assert.equal(jsonlSummary.finalMessage, "recovered");

    const jsonOverflowParser = createOutputParser(loadDriver("claude"));
    for (let index = 0; index < 5; index += 1) {
      jsonOverflowParser.pushStdout(hugeChunk);
    }
    assert.deepEqual(jsonOverflowParser.finish(), {
      finalMessage: "",
      sessionId: null,
      failure: null,
    });
  });
});
