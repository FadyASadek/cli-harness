import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { writeFileAtomic } from "../../lib/json-store.mjs";
import { harnessPaths } from "../../lib/paths.mjs";
import {
  buildSlug,
  isValidSlug,
  readSessions,
  writeSession,
} from "../../lib/session-records.mjs";

const tempDirs = [];

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-harness-sessions-"));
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

describe("lib/session-records.mjs slug validation and generation", () => {
  it("validates slugs across length, traversal, trailing-dot, and Windows reserved-name boundaries", () => {
    assert.equal(isValidSlug("acme-shop--checkout-v2.1"), true);
    assert.equal(isValidSlug("a".repeat(120)), true);

    const invalidSlugs = [
      "",
      "a".repeat(121),
      ".",
      "..",
      "a..b",
      "-leading-dash",
      ".leading-dot",
      "trailing-dot.",
      "../escape",
      "sub/slug",
      "sub\\slug",
      "has space",
      "con",
      "CON",
      "nul.txt",
      "COM1.json",
      "lpt9",
      null,
      123,
    ];
    for (const bad of invalidSlugs) {
      assert.equal(isValidSlug(bad), false, `must reject slug: ${String(bad)}`);
    }
  });

  it("builds safe slugs from cwd and title with fallbacks for non-ASCII, empty, and long values", () => {
    assert.equal(buildSlug("/work/acme-shop", "Add Checkout API!"), "acme-shop--add-checkout-api");
    assert.equal(buildSlug("/work/demo-app", "إضافة ميزة جديدة"), "demo-app--work");
    assert.equal(buildSlug("", ""), "session--work");
    assert.equal(buildSlug("/work/CON", "Fix bug"), "con--fix-bug");
    assert.equal(isValidSlug(buildSlug("/work/" + "x".repeat(80), "y".repeat(90))), true);
  });
});

describe("lib/session-records.mjs persistence and filtering", () => {
  it("writes normalized cli-harness.session.v1 records, strips unknown fields, and sorts by updatedAt desc", () => {
    const { env } = makeTempEnv();
    assert.deepEqual(readSessions(env), []);

    const older = writeSession(
      {
        slug: "acme-shop--auth",
        orchestrator: "claude-code",
        sessionId: "cl-1",
        titleEn: "Auth refactor",
        titleAr: null,
        summaryEn: "In progress",
        summaryAr: "",
        cwd: "/work/acme-shop",
        branch: "feat/auth",
        status: "active",
        checklistPath: "/work/acme-shop/status/auth.md",
        startedAt: 1_700_000_000_000,
        updatedAt: 1_700_000_010_000,
        secretField: "must-not-persist",
      },
      env,
    );
    const newer = writeSession(
      {
        slug: "demo-app--ui",
        orchestrator: "codex",
        sessionId: "cx-2",
        titleEn: "Board RTL",
        titleAr: "واجهة عربية",
        summaryEn: "Waiting for review",
        summaryAr: "بانتظار المراجعة",
        cwd: "/work/demo-app",
        branch: "feat/rtl",
        status: "waiting",
        checklistPath: null,
        startedAt: 1_700_000_005_000,
        updatedAt: 1_700_000_020_000,
      },
      env,
    );

    const sessionsDir = harnessPaths(env).sessions;
    const rawOlder = fs.readFileSync(path.join(sessionsDir, "acme-shop--auth.json"), "utf8");
    assert.equal(rawOlder.includes("must-not-persist"), false);

    // Seed corrupt, mismatched, wrong-schema, and non-json files alongside valid records.
    writeFileAtomic(path.join(sessionsDir, "broken.json"), "{bad", { env });
    writeFileAtomic(
      path.join(sessionsDir, "wrong-schema.json"),
      JSON.stringify({ schema: "other.v1", slug: "wrong-schema", orchestrator: "codex", status: "active", startedAt: 1, updatedAt: 1 }),
      { env },
    );
    writeFileAtomic(
      path.join(sessionsDir, "mismatch.json"),
      JSON.stringify({ schema: "cli-harness.session.v1", slug: "other-slug", orchestrator: "codex", status: "active", startedAt: 1, updatedAt: 1 }),
      { env },
    );
    writeFileAtomic(path.join(sessionsDir, "notes.txt"), "ignored", { env });

    const loaded = readSessions(env);
    assert.deepEqual(loaded, [newer, older]);
  });

  it("never opens auth.json, .key, or credential files in sessions directory", (t) => {
    const { env } = makeTempEnv();
    const sessionsDir = harnessPaths(env).sessions;
    const secretFiles = [
      path.join(sessionsDir, "auth.json"),
      path.join(sessionsDir, "credentials.json"),
      path.join(sessionsDir, ".credentials.json"),
      path.join(sessionsDir, "token.key"),
    ];
    for (const secretPath of secretFiles) {
      writeFileAtomic(secretPath, '{"secret":"do-not-read"}\n', { env });
    }
    writeSession({ slug: "demo-app--clean", orchestrator: "generic" }, env);

    const readPaths = [];
    t.mock.method(fs, "readFileSync", ((orig) => function (...args) {
      readPaths.push(String(args[0]));
      return orig.apply(this, args);
    })(fs.readFileSync));

    const loaded = readSessions(env);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].slug, "demo-app--clean");
    for (const touched of readPaths) {
      const base = path.basename(touched).toLowerCase();
      assert.equal(base === "auth.json" || base.endsWith(".key") || base.includes("credential"), false, `read sensitive file: ${touched}`);
    }
  });

  it("refuses invalid slugs and real-home writes without leaving files behind", () => {
    const { env } = makeTempEnv();
    assert.throws(() => writeSession({ slug: "../escape" }, env), RangeError);
    assert.throws(() => writeSession({ slug: "CON" }, env), RangeError);
    assert.throws(() => writeSession(null, env), TypeError);
    assert.equal(fs.existsSync(harnessPaths(env).sessions), false);

    assert.throws(
      () =>
        writeSession(
          { slug: "demo-app--guard" },
          { CLI_HARNESS_TEST: "1", CLI_HARNESS_HOME: path.join(os.userInfo().homedir, ".cli-harness-guard-test") },
        ),
      (err) => err?.code === "ERR_TEST_GUARD_REAL_HOME",
    );
  });
});
