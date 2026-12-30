import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it, mock } from "node:test";

import {
  ensurePrivateDir,
  readJson,
  writeFileAtomic,
  writeJsonAtomic,
} from "../../lib/json-store.mjs";

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-harness-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  mock.restoreAll();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("lib/json-store.mjs atomic persistence and readJson", () => {
  it("writes files and JSON atomically, supports Buffer content, and leaves no temp files behind", () => {
    const dir = makeTempDir();
    const env = { CLI_HARNESS_TEST: "1" };
    const jsonPath = path.join(dir, "nested", "state.json");

    writeJsonAtomic(jsonPath, { project: "acme-shop", count: 2 }, { env });
    assert.deepEqual(readJson(jsonPath), { project: "acme-shop", count: 2 });
    assert.deepEqual(fs.readdirSync(path.dirname(jsonPath)), ["state.json"]);

    writeJsonAtomic(jsonPath, { project: "acme-shop", count: 3 }, { env });
    assert.deepEqual(readJson(jsonPath), { project: "acme-shop", count: 3 });

    const binPath = path.join(dir, "blob.bin");
    writeFileAtomic(binPath, Buffer.from([0xde, 0xad, 0xbe, 0xef]), { env });
    assert.deepEqual(fs.readFileSync(binPath), Buffer.from([0xde, 0xad, 0xbe, 0xef]));

    if (process.platform !== "win32") {
      assert.equal(fs.statSync(jsonPath).mode & 0o777, 0o600);
      const privDir = ensurePrivateDir(path.join(dir, "private-dir"), { env });
      assert.equal(fs.statSync(privDir).mode & 0o777, 0o700);
    }
  });

  it("refuses writes into real user home under CLI_HARNESS_TEST=1 and rejects unserializable inputs", () => {
    const dir = makeTempDir();
    const env = { CLI_HARNESS_TEST: "1" };
    const forbidden = path.join(os.userInfo().homedir, ".cli-harness-should-never-exist", "x.json");

    assert.throws(
      () => writeJsonAtomic(forbidden, { ok: false }, { env }),
      (err) => err?.code === "ERR_TEST_GUARD_REAL_HOME",
    );
    assert.throws(
      () => ensurePrivateDir(path.dirname(forbidden), { env }),
      (err) => err?.code === "ERR_TEST_GUARD_REAL_HOME",
    );
    assert.equal(fs.existsSync(path.dirname(forbidden)), false);

    assert.throws(() => writeJsonAtomic(path.join(dir, "u.json"), undefined, { env }), TypeError);
    assert.throws(() => writeFileAtomic(path.join(dir, "bad.txt"), 12345, { env }), TypeError);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it("retries rename on EPERM, EACCES, and EBUSY up to 4 times and cleans up temp file on permanent failure", () => {
    const dir = makeTempDir();
    const env = { CLI_HARNESS_TEST: "1" };
    const targetPath = path.join(dir, "retry.json");
    const realRename = fs.renameSync;

    const retryCodes = ["EPERM", "EACCES", "EBUSY", "EPERM"];
    let calls = 0;
    mock.method(fs, "renameSync", (src, dst) => {
      calls += 1;
      if (calls <= retryCodes.length) {
        const err = new Error(`simulated ${retryCodes[calls - 1]}`);
        err.code = retryCodes[calls - 1];
        throw err;
      }
      return realRename(src, dst);
    });

    writeJsonAtomic(targetPath, { recovered: true }, { env });
    assert.equal(calls, 5, "initial attempt + 4 retries");
    assert.deepEqual(readJson(targetPath), { recovered: true });
    assert.deepEqual(fs.readdirSync(dir), ["retry.json"]);

    mock.restoreAll();

    // 5 failures exceeds the 4-retry ceiling and must preserve previous target and delete temp file.
    let failCalls = 0;
    mock.method(fs, "renameSync", () => {
      failCalls += 1;
      const err = new Error("persistent EBUSY");
      err.code = "EBUSY";
      throw err;
    });
    assert.throws(() => writeJsonAtomic(targetPath, { recovered: false }, { env }), /EBUSY/);
    assert.equal(failCalls, 5);
    assert.deepEqual(readJson(targetPath), { recovered: true });
    assert.deepEqual(fs.readdirSync(dir), ["retry.json"]);

    mock.restoreAll();

    // Non-retryable error (EXDEV) fails immediately on first attempt.
    let nonRetryCalls = 0;
    mock.method(fs, "renameSync", () => {
      nonRetryCalls += 1;
      const err = new Error("cross-device");
      err.code = "EXDEV";
      throw err;
    });
    assert.throws(
      () => writeJsonAtomic(targetPath, { x: 1 }, { env }),
      (err) => err?.code === "EXDEV",
    );
    assert.equal(nonRetryCalls, 1);
    assert.deepEqual(fs.readdirSync(dir), ["retry.json"]);
  });

  it("readJson returns null for missing, empty, corrupt, directory, or oversized files and validates maxBytes", () => {
    const dir = makeTempDir();
    const env = { CLI_HARNESS_TEST: "1" };

    assert.equal(readJson(path.join(dir, "missing.json")), null);
    assert.equal(readJson(dir), null);

    const emptyPath = path.join(dir, "empty.json");
    writeFileAtomic(emptyPath, "", { env });
    assert.equal(readJson(emptyPath), null);

    const badPath = path.join(dir, "bad.json");
    writeFileAtomic(badPath, "{invalid", { env });
    assert.equal(readJson(badPath), null);

    const exactPath = path.join(dir, "exact.json");
    const exactPayload = JSON.stringify({ a: "12345" });
    writeFileAtomic(exactPath, exactPayload, { env });
    const exactSize = Buffer.byteLength(exactPayload, "utf8");
    assert.deepEqual(readJson(exactPath, { maxBytes: exactSize }), { a: "12345" });
    assert.equal(readJson(exactPath, { maxBytes: exactSize - 1 }), null);

    assert.throws(() => readJson(exactPath, { maxBytes: 0 }), RangeError);
    assert.throws(() => readJson(exactPath, { maxBytes: -10 }), RangeError);
    assert.throws(() => readJson(exactPath, { maxBytes: Number.NaN }), RangeError);
  });
});
