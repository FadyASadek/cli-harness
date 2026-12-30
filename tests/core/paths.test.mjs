import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  assertWritablePath,
  expandHome,
  harnessHome,
  harnessPaths,
  userHome,
} from "../../lib/paths.mjs";

const tempDirs = [];

function makeTempDir(prefix = "cli-harness-paths-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("lib/paths.mjs home and layout resolution", () => {
  it("resolves userHome, harnessHome, and all nine harnessPaths entries from env overrides", () => {
    const tmp = makeTempDir();
    const fakeUserHome = path.join(tmp, "alice-home");
    const env = { CLI_HARNESS_USER_HOME: fakeUserHome, CLI_HARNESS_TEST: "1" };

    assert.equal(userHome(env), path.resolve(fakeUserHome));
    assert.equal(harnessHome(env), path.join(path.resolve(fakeUserHome), ".cli-harness"));

    const explicitHome = path.join(tmp, "custom-harness");
    const paths = harnessPaths({ ...env, CLI_HARNESS_HOME: explicitHome });
    assert.deepEqual(paths, {
      home: path.resolve(explicitHome),
      app: path.join(path.resolve(explicitHome), "app"),
      config: path.join(path.resolve(explicitHome), "config.json"),
      workers: path.join(path.resolve(explicitHome), "workers"),
      runs: path.join(path.resolve(explicitHome), "runs"),
      sessions: path.join(path.resolve(explicitHome), "sessions"),
      status: path.join(path.resolve(explicitHome), "status"),
      backups: path.join(path.resolve(explicitHome), "backups"),
      manifest: path.join(path.resolve(explicitHome), "install-manifest.json"),
    });
  });

  it("falls back to os.homedir() when env overrides are absent or blank", () => {
    assert.equal(userHome({}), path.resolve(os.homedir()));
    assert.equal(userHome({ CLI_HARNESS_USER_HOME: "   " }), path.resolve(os.homedir()));
    assert.equal(
      harnessHome({ CLI_HARNESS_HOME: "  ", CLI_HARNESS_USER_HOME: path.join(os.tmpdir(), "u") }),
      path.join(path.resolve(path.join(os.tmpdir(), "u")), ".cli-harness"),
    );
  });

  it("expands {userHome}, {harnessHome}, and leading tilde safely including $ characters", () => {
    const tmp = makeTempDir();
    const specialHome = path.join(tmp, "dir-$&-home");
    const env = { CLI_HARNESS_USER_HOME: specialHome, CLI_HARNESS_TEST: "1" };

    assert.equal(
      expandHome("{userHome}/.acme/AGENTS.md", env),
      path.join(specialHome, ".acme", "AGENTS.md"),
    );
    assert.equal(
      expandHome("{harnessHome}/workers/custom.json", env),
      path.join(specialHome, ".cli-harness", "workers", "custom.json"),
    );
    assert.equal(expandHome("~", env), path.resolve(specialHome));
    assert.equal(expandHome("~/docs/note.md", env), path.join(specialHome, "docs", "note.md"));
    assert.equal(expandHome("~other/file.txt", env), "~other/file.txt");
    assert.throws(() => expandHome(null, env), TypeError);
  });
});

describe("lib/paths.mjs assertWritablePath test guard", () => {
  it("refuses writes to real user home and nested nonexistent paths when CLI_HARNESS_TEST=1", () => {
    const realHome = os.userInfo().homedir;
    const guardEnv = { CLI_HARNESS_TEST: "1" };

    const refusedTargets = [
      realHome,
      path.join(realHome, ".cli-harness", "config.json"),
      path.join(realHome, ".nonexistent-parent-dir", "deep", "file.json"),
    ];
    for (const target of refusedTargets) {
      assert.throws(
        () => assertWritablePath(target, guardEnv),
        (err) => err?.code === "ERR_TEST_GUARD_REAL_HOME",
        `must refuse ${target}`,
      );
    }

    assert.throws(() => assertWritablePath("", guardEnv), TypeError);
    assert.throws(() => assertWritablePath("   ", guardEnv), TypeError);
    assert.throws(() => assertWritablePath(null, guardEnv), TypeError);
  });

  it("allows writes inside OS temp dir and inside CLI_HARNESS_TEST_ROOT when CLI_HARNESS_TEST=1", () => {
    const tmp = makeTempDir();
    const env = { CLI_HARNESS_TEST: "1" };
    assert.doesNotThrow(() => assertWritablePath(path.join(tmp, "nested", "config.json"), env));

    const fakeRootInsideHome = path.join(os.userInfo().homedir, ".cli-harness-test-allowed-only");
    const rootEnv = { CLI_HARNESS_TEST: "1", CLI_HARNESS_TEST_ROOT: fakeRootInsideHome };
    assert.doesNotThrow(() =>
      assertWritablePath(path.join(fakeRootInsideHome, "sub", "file.json"), rootEnv),
    );
    assert.throws(
      () => assertWritablePath(path.join(os.userInfo().homedir, ".cli-harness", "config.json"), rootEnv),
      (err) => err?.code === "ERR_TEST_GUARD_REAL_HOME",
    );
  });

  it("refuses a symlink inside tmpdir that resolves to the real user home", (t) => {
    const tmp = makeTempDir();
    const realHome = os.userInfo().homedir;
    const linkPath = path.join(tmp, "escape-link");
    try {
      fs.symlinkSync(realHome, linkPath, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      if (err?.code === "EPERM" || err?.code === "EACCES") {
        t.skip("symlink/junction creation not permitted in this environment");
        return;
      }
      throw err;
    }

    assert.throws(
      () => assertWritablePath(path.join(linkPath, "nonexistent-sub", "file.json"), { CLI_HARNESS_TEST: "1" }),
      (err) => err?.code === "ERR_TEST_GUARD_REAL_HOME",
    );
  });

  it("does not throw when CLI_HARNESS_TEST is explicitly disabled", () => {
    const realHome = os.userInfo().homedir;
    assert.doesNotThrow(() =>
      assertWritablePath(path.join(realHome, ".cli-harness", "config.json"), { CLI_HARNESS_TEST: "0" }),
    );
    assert.doesNotThrow(() =>
      assertWritablePath(path.join(realHome, ".cli-harness", "config.json"), { CLI_HARNESS_TEST: "false" }),
    );
  });
});
