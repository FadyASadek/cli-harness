import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  mergeChecklists,
  normalizePathKey,
  parseChecklist,
  pruneChecklistCache,
  readChecklistFile,
} from "../../live-board/lib/checklist.mjs";

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-harness-checklist-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("live-board/lib/checklist.mjs parsing realistic checklists", () => {
  it("extracts session link, nested bold sub-groups, commit hashes, publish marks, and waiting items", () => {
    const markdown = [
      '# acme-shop: Checkout flow and billing hotfix',
      '- Session: "Acme Checkout"',
      "",
      "## fix/checkout (worktree checkout)",
      "- [x] Validate coupon expiry `1908a41`, local commit",
      "- [x] Rebase cart totals (amended `1fbbf32`, now `820335b` after rebase, local; ready to push)",
      "- [x] S1 final: `ac5b0a0`, local commit on top of hotfix `ea517bb`",
      "- [x] Ship webhook retries `47bf4a5`, pushed",
      "- [ ] Merge pull request #7 after review",
      "",
      "## Deferred by owner",
      "- Keep legacy receipt endpoint until next quarter",
      "",
      "**Phase 2: payment screens (6)**",
      "On GitHub as its own branch, not merged yet.",
      "- [~] Connect checkout screens",
      "  - [x] Step 1 of 3: address form `3f9973d`, local",
      "  - [~] Step 2 of 3: **card entry** and `3DS` prompt",
      "    - [ ] Confirm RTL digit order",
      "  - [ ] Step 3 of 3: order confirmation",
      "- [ ] Push the local commits once step 3 passes",
      "",
      "## Waiting on you",
      "1. Confirm whether to comment on issues #3 and #4",
      "2. Approve merging pull request #7",
    ].join("\n");

    const parsed = parseChecklist(markdown);
    assert.equal(parsed.title, "acme-shop: Checkout flow and billing hotfix");
    assert.equal(parsed.sessionName, "Acme Checkout");

    const groupTitles = parsed.groups.map((group) => group.title);
    assert.deepEqual(groupTitles, [
      "fix/checkout (worktree checkout)",
      "Phase 2: payment screens (6)",
    ]);

    const checkoutItems = parsed.groups[0].items;
    assert.equal(checkoutItems[0].state, "done");
    assert.equal(checkoutItems[0].commit, "1908a41");
    assert.equal(checkoutItems[0].publish, "local");

    assert.equal(checkoutItems[1].commit, "820335b");
    assert.equal(checkoutItems[1].publish, "local");

    assert.equal(checkoutItems[2].commit, "ac5b0a0");
    assert.equal(checkoutItems[2].publish, "local");

    assert.equal(checkoutItems[3].commit, "47bf4a5");
    assert.equal(checkoutItems[3].publish, "pushed");

    assert.equal(checkoutItems[4].state, "pending");
    assert.equal(checkoutItems[4].commit, null);
    assert.equal(checkoutItems[4].publish, null);

    const phase2Items = parsed.groups[1].items;
    assert.deepEqual(
      phase2Items.map((entry) => ({ state: entry.state, depth: entry.depth })),
      [
        { state: "in_progress", depth: 0 },
        { state: "done", depth: 1 },
        { state: "in_progress", depth: 1 },
        { state: "pending", depth: 2 },
        { state: "pending", depth: 1 },
        { state: "pending", depth: 0 },
      ],
    );
    assert.equal(phase2Items[2].text.includes("**"), false);
    assert.equal(phase2Items[2].text, "Step 2 of 3: card entry and `3DS` prompt");
    assert.equal(phase2Items[5].publish, null);

    assert.deepEqual(parsed.waiting, [
      "Confirm whether to comment on issues #3 and #4",
      "Approve merging pull request #7",
    ]);
  });

  it("extracts bare hashes without misclassifying numbers or 'local API' prose, and falls back to H1 when ungrouped", () => {
    const markdown = [
      "# demo-app: API localization",
      "Session scope: catalog endpoints",
      "",
      "- [x] Add catalog translations fefd35f, pushed",
      "- [x] Benchmark 100,000 products and 2,706 categories in 1234567 ms",
      "- [x] Verify against local API server (not pushed)",
      "- [x] Rebase local commit, then pushed `9ab12cd`",
      "",
      "Waiting on you: None",
    ].join("\n");

    const parsed = parseChecklist(markdown);
    assert.equal(parsed.sessionName, null);
    assert.deepEqual(parsed.waiting, []);
    assert.equal(parsed.groups.length, 1);
    assert.equal(parsed.groups[0].title, "demo-app: API localization");

    const items = parsed.groups[0].items;
    assert.equal(items[0].commit, "fefd35f");
    assert.equal(items[0].publish, "pushed");
    assert.equal(items[1].commit, null);
    assert.equal(items[2].publish, null);
    assert.equal(items[3].commit, "9ab12cd");
    assert.equal(items[3].publish, "pushed");
  });
});

describe("live-board/lib/checklist.mjs adversarial inputs, fences, and waiting boundaries", () => {
  it("handles Waiting on you variants, None forms, wrapped lines, and preserves subsequent groups", () => {
    for (const noneForm of [
      "Waiting on you: None",
      "Waiting on you: none.",
      "**Waiting on you:** (none)",
      "## Waiting on you\n- None\n",
      "## Waiting on you\nNone.\n",
      "## Waiting on you\n- [x] Already resolved\n",
    ]) {
      const parsed = parseChecklist(`# Demo\n- [x] Done\n${noneForm}`);
      assert.deepEqual(parsed.waiting, [], `expected empty waiting for: ${noneForm}`);
    }

    const wrapped = parseChecklist([
      "# Waiting formatting",
      "## Tasks",
      "- [x] Ship patch",
      "## Waiting on you",
      "1. First question wrapped onto",
      "  an indented line",
      "and an unmarked line right after it",
      "2) Second question with paren marker",
      "    # 4-space indented text stays part of item",
      "- Bullet question",
      "  continued bullet line",
      "- [x] Resolved item",
      "  must not attach to previous item",
      "- None (except PR #7 review)",
      "",
      "Prose after blank line does not belong to waiting",
      "- [ ] Task after blank line stays a task",
      "## Later group",
      "- [ ] Next task",
    ].join("\n"));

    assert.deepEqual(wrapped.waiting, [
      "First question wrapped onto an indented line and an unmarked line right after it",
      "Second question with paren marker # 4-space indented text stays part of item",
      "Bullet question continued bullet line",
      "None (except PR #7 review)",
    ]);
    assert.deepEqual(
      wrapped.groups.map((group) => group.title),
      ["Tasks", "Waiting formatting", "Later group"],
    );
    assert.equal(wrapped.groups[1].items[0].text, "Task after blank line stays a task");

    const bareInline = parseChecklist([
      "# Sprint",
      "Waiting on you:",
      "  1. Approve tag",
      "  2. Confirm release notes",
      "",
      "Do not deploy before tag.",
      "- [ ] Tag release",
    ].join("\n"));
    assert.deepEqual(bareInline.waiting, ["Approve tag", "Confirm release notes"]);
    assert.equal(bareInline.groups[0].items[0].text, "Tag release");

    const specialNumbered = parseChecklist([
      "# Special",
      "## Waiting on you",
      "1. # Hash item",
      "2. ```fence item",
      "3. - [x] Not a checkbox",
      "4. None",
    ].join("\n"));
    assert.deepEqual(specialNumbered.waiting, [
      "# Hash item",
      "```fence item",
      "- [x] Not a checkbox",
      "None",
    ]);
  });

  it("obeys CommonMark fence rules, tracks mixed space/tab nesting, and stops waiting at structural terminators", () => {
    const inlineCodeInWaiting = parseChecklist(
      "# Plan\n## Waiting on you\n```--stall-min 0``` or default 20?\n\n## Tasks\n- [x] Critical work\n",
    );
    assert.deepEqual(inlineCodeInWaiting.waiting, ["```--stall-min 0``` or default 20?"]);
    assert.equal(inlineCodeInWaiting.groups[0].items[0].text, "Critical work");

    const nestedWithFences = parseChecklist([
      "# Nested",
      "~~~markdown",
      '- Session: "Fake Session"',
      "## Waiting on you",
      "- Fake question",
      "~~~",
      "````md",
      "```",
      "- [x] Still fenced",
      "````",
      "### Real Group",
      "- [~] Level 0",
      "    - [x] Level 1",
      "        - [ ] Level 2",
      "    - [x] Back to 1",
      "\t- [ ] Tab level 1",
      "- [ ] Back to 0",
    ].join("\n"));
    assert.equal(nestedWithFences.sessionName, null);
    assert.deepEqual(nestedWithFences.waiting, []);
    assert.deepEqual(
      nestedWithFences.groups[0].items.map((entry) => entry.depth),
      [0, 1, 2, 1, 1, 0],
    );

    for (const footer of [
      "#### Notes\nFooter note",
      "---\nFooter after break",
      "> Quoted note",
      "| Col A | Col B |\n| --- | --- |",
    ]) {
      const parsed = parseChecklist(`# Plan\n## Waiting on you\n- Real Q\n${footer}\n`);
      assert.deepEqual(parsed.waiting, ["Real Q"], `footer must not enter waiting: ${footer}`);
    }
  });

  it("preserves XSS strings verbatim, avoids backtracking on 20k-token lines, and merges checklists without duplicate waiting items", () => {
    assert.deepEqual(parseChecklist(""), { title: null, sessionName: null, groups: [], waiting: [] });
    assert.deepEqual(parseChecklist(null), { title: null, sessionName: null, groups: [], waiting: [] });

    const xss = '<script>alert("xss")</script> <img src=x onerror=alert(1)>';
    const longFiller = "**a".repeat(20_000) + " tail";
    const md = [
      `# ${xss}`,
      "## <script>bad()</script>",
      `- [x] ${xss} \`dead123\`, not pushed`,
      `- [ ] ${longFiller}`,
      "- [ ] a **b** **c",
      `Waiting on you: ${xss}`,
    ].join("\n");

    const started = Date.now();
    const parsed = parseChecklist(md);
    assert.ok(Date.now() - started < 1_000, "parser must run in linear time on long lines");
    assert.equal(parsed.title, xss);
    assert.equal(parsed.groups[0].items[0].commit, "dead123");
    assert.equal(parsed.groups[0].items[0].publish, null);
    assert.equal(parsed.groups[0].items[1].text.endsWith(" tail"), true);
    assert.equal(parsed.groups[0].items[2].text, "a b **c");
    assert.deepEqual(parsed.waiting, [xss]);

    const merged = mergeChecklists([
      parseChecklist("# A\n## G1\n- [x] One\nWaiting on you: Q1\n"),
      null,
      parseChecklist("# B\n## G2\n- [ ] Two\n## Waiting on you\n- Q1\n- Q2\n"),
    ]);
    assert.deepEqual(merged.groups.map((group) => group.title), ["G1", "G2"]);
    assert.deepEqual(merged.waiting, ["Q1", "Q2"]);
  });

  it("caches checklist files by mtime/size, prunes removed entries, and ignores missing or >4 MB files", () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, "demo-app--plan.md");
    fs.writeFileSync(filePath, "# Demo\n## Tasks\n- [ ] Step 1\n", "utf8");

    const first = readChecklistFile(filePath);
    assert.ok(first);
    assert.equal(first.slug, "demo-app--plan");
    assert.equal(readChecklistFile(filePath), first, "unchanged file must hit mtime/size cache");

    fs.writeFileSync(filePath, "# Demo\n## Tasks\n- [x] Step 1\n- [ ] Step 2\n", "utf8");
    const updated = readChecklistFile(filePath);
    assert.notEqual(updated, first);
    assert.equal(updated.parsed.groups[0].items.length, 2);

    const oversized = path.join(dir, "huge.md");
    const fd = fs.openSync(oversized, "w");
    try {
      fs.ftruncateSync(fd, 4 * 1024 * 1024 + 1);
    } finally {
      fs.closeSync(fd);
    }
    assert.equal(readChecklistFile(oversized), null);
    assert.equal(readChecklistFile(path.join(dir, "does-not-exist.md")), null);

    fs.unlinkSync(filePath);
    pruneChecklistCache(new Set(), [`${normalizePathKey(dir)}${path.sep}`]);
    assert.equal(readChecklistFile(filePath), null);
  });
});
