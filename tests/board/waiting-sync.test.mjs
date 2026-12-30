import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { parseChecklist } from "../../live-board/lib/checklist.mjs";
import { acquireLock, releaseLockSync } from "../../live-board/lib/lock-file.mjs";
import {
  normalizeWaitingItems,
  rewriteWaitingSection,
  syncChecklistWaitingFile,
} from "../../live-board/lib/waiting-sync.mjs";

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const tempDirs = [];

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-harness-waiting-"));
  tempDirs.push(root);
  return {
    root,
    env: {
      CLI_HARNESS_TEST: "1",
      CLI_HARNESS_USER_HOME: root,
      CLI_HARNESS_HOME: path.join(root, ".cli-harness"),
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("live-board/lib/waiting-sync.mjs rewrite and normalization", () => {
  it("normalizes multiline waiting items to single lines and rejects empty inputs", () => {
    assert.deepEqual(
      normalizeWaitingItems(["  Approve release\r\nnow ", "Pick\ncolor\t"]),
      ["Approve release now", "Pick color"],
    );
    for (const bad of [[], null, [""], ["   \r\n\t  "], ["Valid", "  "]]) {
      assert.throws(() => normalizeWaitingItems(bad));
    }
  });

  it("preserves UTF-8 BOM, CRLF line endings, and every byte outside the first Waiting on you section", () => {
    const prefix = "# Title — عربي\r\n\r\n## Work\r\n- [x] Done `abc1234`, pushed\r\n\r\n## Waiting on you\r\n";
    const oldWaiting = "- Old item 1\r\n- Old item 2\r\n";
    const suffix = "\r\n## Later Group\r\n- [ ] Still untouched\r\n\r\n## Waiting on you\r\n- Second section untouched\r\n";
    const original = Buffer.concat([UTF8_BOM, Buffer.from(prefix + oldWaiting + suffix, "utf8")]);

    const updated = rewriteWaitingSection(original, ["Approve PR #7", "Confirm staging build"]);
    assert.equal(updated.subarray(0, 3).equals(UTF8_BOM), true);
    const text = updated.subarray(3).toString("utf8");
    assert.equal(text.includes("\n") && !/(?<!\r)\n/.test(text), true);
    assert.equal(text, `${prefix}1. Approve PR #7\r\n2. Confirm staging build\r\n${suffix}`);

    const cleared = rewriteWaitingSection(updated, []);
    assert.equal(cleared.subarray(0, 3).equals(UTF8_BOM), true);
    assert.equal(cleared.subarray(3).toString("utf8"), `${prefix}- None\r\n${suffix}`);
  });

  it("creates missing sections, replaces inline forms, ignores code fences, and protects unheaded trailing text", () => {
    const missingOrig = Buffer.from("# Plan\r\n## Tasks\r\n- [x] Step 1", "utf8");
    assert.equal(
      rewriteWaitingSection(missingOrig, ["Pick release date"]).toString("utf8"),
      "# Plan\r\n## Tasks\r\n- [x] Step 1\r\n\r\n## Waiting on you\r\n1. Pick release date\r\n",
    );

    const inlineOrig = Buffer.from("# Plan\n## Tasks\n- [x] Done\n\nWaiting on you: None\n\n## Notes\n- Keep\n", "utf8");
    assert.equal(
      rewriteWaitingSection(inlineOrig, ["Ship now?"]).toString("utf8"),
      "# Plan\n## Tasks\n- [x] Done\n\n## Waiting on you\n1. Ship now?\n\n## Notes\n- Keep\n",
    );

    const unheaded = "# Sprint\n\nWaiting on you: None\n\nDo not deploy before tag.\n- [ ] Tag release\n- [x] Build artifact\n";
    let buf = Buffer.from(unheaded, "utf8");
    for (const questions of [["Q1"], ["Q2", "Q2b"], []]) {
      buf = rewriteWaitingSection(buf, questions);
      const rendered = buf.toString("utf8");
      assert.equal(rendered.includes("Do not deploy before tag.\n- [ ] Tag release\n- [x] Build artifact\n"), true);
      const parsed = parseChecklist(rendered);
      assert.deepEqual(parsed.waiting, questions);
      assert.deepEqual(parsed.groups[0].items.map((entry) => entry.text), ["Tag release", "Build artifact"]);
    }

    const fenced = Buffer.from("# Plan\n```md\n## Waiting on you\n- Fake\n```\n\n## Real\n- [ ] Task\n", "utf8");
    assert.equal(
      rewriteWaitingSection(fenced, ["Real question"]).toString("utf8"),
      "# Plan\n```md\n## Waiting on you\n- Fake\n```\n\n## Real\n- [ ] Task\n\n## Waiting on you\n1. Real question\n",
    );
  });

  it("property: repeated syncs and clearing preserve all non-item lines and checklist groups across 80 generated shapes", () => {
    const eols = ["\n", "\r\n"];
    const boms = [false, true];
    const waitingForms = ["none", "inline-none", "inline-item", "section-end", "section-middle"];
    const extras = [
      ["~~~txt", "## Waiting on you", "- Inside tilde fence", "~~~"],
      ["#### Notes", "Keep note line.", "---", "After break."],
      ["> Keep blockquote", "| Col | Val |", "| --- | --- |", "| x | y |"],
      ["Do not deploy before tag.", "- [ ] Unheaded task", "- [x] Unheaded done `abc1234`, pushed"],
    ];

    let caseCount = 0;
    for (const eol of eols) {
      for (const withBom of boms) {
        for (const form of waitingForms) {
          for (const extraBlock of extras) {
            caseCount += 1;
            const nonItemLines = [
              `# Generated Plan ${caseCount}`,
              "## Main Group",
              `- [x] Built core ${caseCount} \`1234abc\`, pushed`,
              `- [ ] Finish polish ${caseCount}`,
              ...extraBlock,
            ];
            let docLines;
            if (form === "none") {
              docLines = [...nonItemLines];
            } else if (form === "inline-none") {
              docLines = [nonItemLines[0], "", "Waiting on you: None", "", ...nonItemLines.slice(1)];
            } else if (form === "inline-item") {
              docLines = [nonItemLines[0], "", "Waiting on you: Old inline", "", ...nonItemLines.slice(1)];
            } else if (form === "section-end") {
              docLines = [...nonItemLines, "", "## Waiting on you", "- Old item"];
            } else {
              docLines = [
                nonItemLines[0],
                "",
                "## Waiting on you",
                "- Old middle item",
                "",
                ...nonItemLines.slice(1),
              ];
            }

            const rawText = docLines.join(eol) + eol;
            const initialBuf = withBom
              ? Buffer.concat([UTF8_BOM, Buffer.from(rawText, "utf8")])
              : Buffer.from(rawText, "utf8");
            const initialGroups = parseChecklist(rawText).groups;

            let current = initialBuf;
            for (const stepItems of [["Step 1 Q"], ["Step 2 A", "Step 2 B"], ["Step 3 final"]]) {
              current = rewriteWaitingSection(current, stepItems);
              const decoded = (withBom ? current.subarray(3) : current).toString("utf8");
              const parsed = parseChecklist(decoded);
              assert.deepEqual(parsed.waiting, stepItems);
              assert.deepEqual(parsed.groups, initialGroups);
            }

            current = rewriteWaitingSection(current, []);
            assert.equal(current.subarray(0, 3).equals(UTF8_BOM), withBom);
            const finalText = (withBom ? current.subarray(3) : current).toString("utf8");
            assert.deepEqual(parseChecklist(finalText).waiting, []);
            assert.deepEqual(parseChecklist(finalText).groups, initialGroups);
            for (const mustKeep of nonItemLines) {
              assert.equal(finalText.includes(mustKeep), true, `lost line "${mustKeep}" in case ${caseCount}`);
            }
          }
        }
      }
    }
    assert.equal(caseCount, 80);
  });
});

describe("live-board/lib/waiting-sync.mjs disk safety, encoding refusal, and concurrency", () => {
  it("refuses UTF-16 BOM, invalid UTF-8, missing files, and real-home writes without modifying disk", async () => {
    const { root, env } = makeTempEnv();
    const cases = [
      { name: "utf16-le.md", bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("# Title\n", "utf16le")]), pattern: /UTF-16/i },
      { name: "utf16-be.md", bytes: Buffer.from([0xfe, 0xff, 0x00, 0x23, 0x00, 0x20, 0x00, 0x41]), pattern: /UTF-16/i },
      { name: "invalid-utf8.md", bytes: Buffer.from([0x23, 0x20, 0x41, 0x0a, 0xc3, 0x28, 0x80]), pattern: /invalid UTF-8/i },
    ];

    for (const tc of cases) {
      const filePath = path.join(root, tc.name);
      fs.writeFileSync(filePath, tc.bytes);
      await assert.rejects(() => syncChecklistWaitingFile(filePath, ["Question"], { env }), tc.pattern);
      assert.equal(fs.readFileSync(filePath).equals(tc.bytes), true);
    }

    await assert.rejects(
      () => syncChecklistWaitingFile(path.join(root, "missing.md"), ["Q"], { env }),
      /does not exist/i,
    );

    const realHomeTarget = path.join(os.userInfo().homedir, ".cli-harness-refuse-waiting.md");
    await assert.rejects(
      () => syncChecklistWaitingFile(realHomeTarget, ["Q"], { env }),
      (err) => err?.code === "ERR_TEST_GUARD_REAL_HOME",
    );
  });

  it("retries without losing an external edit that lands between read and rename", async (t) => {
    const { root, env } = makeTempEnv();
    const filePath = path.join(root, "concurrent.md");
    fs.writeFileSync(
      filePath,
      "# Work\n## Tasks\n- [x] Initial task\n\n## Waiting on you\n- Old\n",
      "utf8",
    );

    let injected = false;
    t.mock.method(fs, "writeFileSync", ((orig) => function (...args) {
      const ret = orig.apply(this, args);
      if (!injected && String(args[0]).endsWith(".tmp")) {
        injected = true;
        const current = fs.readFileSync(filePath, "utf8");
        fs.writeFileSync(
          filePath,
          current.replace("- [x] Initial task\n", "- [x] Initial task\n- [x] External edit\n"),
          "utf8",
        );
      }
      return ret;
    })(fs.writeFileSync));

    await syncChecklistWaitingFile(filePath, ["Fresh question"], { env });
    assert.equal(injected, true);
    const finalText = fs.readFileSync(filePath, "utf8");
    assert.equal(finalText.includes("- [x] External edit"), true);
    assert.deepEqual(parseChecklist(finalText).waiting, ["Fresh question"]);
  });

  it("takes over a stale lock owned by a dead PID and respects active locks", async () => {
    const { root, env } = makeTempEnv();
    const lockPath = path.join(root, "section.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, nonce: "dead", at: Date.now() - 60_000 }), "utf8");

    const acquired = await acquireLock(lockPath, { waitMs: 500, staleMs: 1_000, env });
    assert.ok(acquired, "stale dead-PID lock must be taken over");

    const blocked = await acquireLock(lockPath, { waitMs: 80, staleMs: 30_000, env });
    assert.equal(blocked, null, "live lock must block competing caller");

    releaseLockSync(acquired);
    assert.equal(fs.existsSync(lockPath), false);
  });
});
