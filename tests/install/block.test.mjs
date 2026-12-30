import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  detectEol,
  formatBlock,
  hashBlockContent,
  insertBlock,
  parseBlock,
  removeBlock,
  replaceBlock,
} from "../../lib/install/block.mjs";

describe("lib/install/block.mjs pure block hashing and round-trip preservation", () => {
  it("computes identical LF-normalised SHA-256 hashes across LF, CRLF, and trailing-newline variants", () => {
    const lfNoTrail = "line one\nline two";
    const lfTrail = "line one\nline two\n";
    const crlfNoTrail = "line one\r\nline two";
    const crlfTrail = "line one\r\nline two\r\n";

    const expected = hashBlockContent(lfNoTrail);
    assert.match(expected, /^[0-9a-f]{64}$/);
    assert.equal(hashBlockContent(lfTrail), expected);
    assert.equal(hashBlockContent(crlfNoTrail), expected);
    assert.equal(hashBlockContent(crlfTrail), expected);

    // Extra blank line or trailing space must change the hash.
    assert.notEqual(hashBlockContent("line one\nline two\n\n"), expected);
    assert.notEqual(hashBlockContent("line one\nline two \n"), expected);
    assert.notEqual(hashBlockContent(""), hashBlockContent("\n"));
  });

  it("preserves every original file shape byte-for-byte across insert, replace, and remove", () => {
    const shapes = [
      { label: "empty file", text: "" },
      { label: "UTF-8 BOM only", text: "\uFEFF" },
      { label: "single line without trailing newline", text: "# Acme instructions" },
      { label: "UTF-8 BOM without trailing newline", text: "\uFEFF# Acme instructions" },
      { label: "LF with single trailing newline", text: "# Acme\nKeep this.\n" },
      { label: "LF with double trailing newline", text: "# Acme\nKeep this.\n\n" },
      { label: "CRLF with trailing newline", text: "# Acme\r\nKeep this.\r\n" },
      { label: "CRLF without trailing newline", text: "# Acme\r\nKeep this." },
      { label: "UTF-8 BOM with CRLF", text: "\uFEFF# Acme\r\nLine 2\r\n" },
      { label: "mixed line endings", text: "first\nsecond\r\nthird\n" },
      { label: "single blank newline", text: "\n" },
      { label: "spaces only no newline", text: "   " },
    ];

    const bodyV1 = "Policy v1 line A\nPolicy v1 line B";
    const bodyV2 = "Policy v2 updated\nSecond line";

    for (const comment of ["html", "#"]) {
      for (const shape of shapes) {
        const inserted = insertBlock(shape.text, bodyV1, { comment });
        const parsedV1 = parseBlock(inserted.text, { comment });
        assert.equal(parsedV1.found, true, `${comment} / ${shape.label}`);
        assert.equal(parsedV1.intact, true, `${comment} / ${shape.label}`);
        assert.equal(parsedV1.declaredHash, inserted.hash);
        assert.equal(parsedV1.hasBom, shape.text.startsWith("\uFEFF"));

        if (shape.text.includes("\r\n") && !shape.text.startsWith("first\n")) {
          assert.equal(detectEol(inserted.text), "\r\n", `keeps CRLF for ${shape.label}`);
        }

        const replaced = replaceBlock(inserted.text, bodyV2, { comment });
        const parsedV2 = parseBlock(replaced.text, { comment });
        assert.equal(parsedV2.found, true);
        assert.equal(parsedV2.intact, true);
        assert.equal(parsedV2.declaredHash, replaced.hash);
        assert.equal(replaced.previousHash, inserted.hash);
        assert.equal(replaced.wasIntact, true);

        const removed = removeBlock(replaced.text, { comment });
        assert.equal(removed.removed, true);
        assert.equal(removed.wasIntact, true);
        assert.equal(
          removed.text,
          shape.text,
          `round-trip byte mismatch for ${comment} / ${shape.label}`,
        );
      }
    }
  });

  it("handles empty block bodies, content added after a block, and no-op remove when absent", () => {
    const insertedEmpty = insertBlock("# Header\n", "");
    const parsedEmpty = parseBlock(insertedEmpty.text);
    assert.equal(parsedEmpty.found, true);
    assert.equal(parsedEmpty.intact, true);
    assert.equal(parsedEmpty.content, "");
    assert.equal(removeBlock(insertedEmpty.text).text, "# Header\n");

    const withAfter = `${insertBlock("# Before\n", "Managed").text}\n# After\n`;
    const replacedWithAfter = replaceBlock(withAfter, "Managed v2");
    assert.equal(replacedWithAfter.text.startsWith("# Before\n\n"), true);
    assert.equal(replacedWithAfter.text.endsWith("\n\n# After\n"), true);
    assert.equal(removeBlock(replacedWithAfter.text).text, "# Before\n\n# After\n");

    const adjacent = `# Before\n${formatBlock("Managed").text}\n# After\n`;
    assert.equal(removeBlock(adjacent).text, "# Before\n# After\n");

    const absent = removeBlock("# Plain user file\n");
    assert.deepEqual(absent, {
      text: "# Plain user file\n",
      removed: false,
      previousHash: null,
      wasIntact: true,
    });
  });

  it("detects hand-edited block content while remaining invariant across LF/CRLF conversion", () => {
    const inserted = insertBlock("# Notes\n", "Rule A\nRule B");
    const crlfConverted = inserted.text.replaceAll("\n", "\r\n");
    const parsedCrlf = parseBlock(crlfConverted);
    assert.equal(parsedCrlf.found, true);
    assert.equal(parsedCrlf.intact, true);

    const tampered = inserted.text.replace("Rule B", "Rule B edited");
    const parsedTampered = parseBlock(tampered);
    assert.equal(parsedTampered.found, true);
    assert.equal(parsedTampered.intact, false);
    assert.notEqual(parsedTampered.declaredHash, parsedTampered.actualHash);

    const replaced = replaceBlock(tampered, "Rule A\nRule B");
    assert.equal(replaced.wasIntact, false);
    assert.equal(parseBlock(replaced.text).intact, true);
  });

  it("ignores markers inside Markdown code fences, indented lines, and inline prose", () => {
    const fakeHash = "0".repeat(64);
    const docWithIgnored = [
      "# Docs",
      "",
      "Inline <!-- cli-harness:begin sha256=" + fakeHash + " --> text",
      "  <!-- cli-harness:begin sha256=" + fakeHash + " -->",
      "\t<!-- cli-harness:end -->",
      "```markdown",
      `<!-- cli-harness:begin sha256=${fakeHash} -->`,
      "Example inside backtick fence",
      "<!-- cli-harness:end -->",
      "```",
      "~~~~",
      `<!-- cli-harness:begin sha256=${fakeHash} -->`,
      "```",
      "still inside tilde fence",
      "<!-- cli-harness:end -->",
      "~~~~",
      "````md",
      "```",
      `<!-- cli-harness:begin sha256=${fakeHash} -->`,
      "still inside 4-backtick fence",
      "````",
      "",
    ].join("\n");

    assert.equal(parseBlock(docWithIgnored).found, false);

    const inserted = insertBlock(docWithIgnored, "Real managed policy");
    const parsed = parseBlock(inserted.text);
    assert.equal(parsed.found, true);
    assert.equal(parsed.intact, true);
    assert.equal(parsed.content, "Real managed policy\n");
    assert.equal(removeBlock(inserted.text).text, docWithIgnored);

    // Unclosed code fence hides everything after it from marker scanning.
    const unclosedFence = `\`\`\`\n<!-- cli-harness:begin sha256=${fakeHash} -->\n`;
    assert.equal(parseBlock(unclosedFence).found, false);
  });

  it("throws structured errors for damaged, duplicate, out-of-order, or unsafe markers", () => {
    const validHash = hashBlockContent("hello");
    const damagedCases = [
      "<!-- cli-harness:begin -->\nhello\n<!-- cli-harness:end -->\n",
      "<!-- cli-harness:begin sha256=not-hex -->\nhello\n<!-- cli-harness:end -->\n",
      `<!-- cli-harness:begin sha256=${"A".repeat(64)} -->\nhello\n<!-- cli-harness:end -->\n`,
      `<!-- cli-harness:begin sha256=${validHash} --> trailing\nhello\n<!-- cli-harness:end -->\n`,
      `<!-- cli-harness:begin sha256=${validHash} -->\nhello\n<!-- cli-harness:end --> trailing\n`,
      `<!-- cli-harness:begin sha256=${validHash} -->\nunclosed body\n`,
      "<!-- cli-harness:end -->\n",
      `<!-- cli-harness:end -->\n<!-- cli-harness:begin sha256=${validHash} -->\n`,
    ];

    for (const sample of damagedCases) {
      assert.throws(
        () => parseBlock(sample),
        (err) => err?.code === "ERR_BLOCK_DAMAGED",
        `expected ERR_BLOCK_DAMAGED for: ${JSON.stringify(sample)}`,
      );
    }

    const validBlock = formatBlock("hello").text;
    const duplicateCases = [
      `${validBlock}\n\n${validBlock}\n`,
      `<!-- cli-harness:begin sha256=${validHash} -->\n<!-- cli-harness:begin sha256=${validHash} -->\n`,
      "<!-- cli-harness:end -->\n<!-- cli-harness:end -->\n",
      `${validBlock}\n<!-- cli-harness:end -->\n`,
    ];
    for (const sample of duplicateCases) {
      assert.throws(
        () => parseBlock(sample),
        (err) => err?.code === "ERR_BLOCK_DUPLICATE",
        `expected ERR_BLOCK_DUPLICATE for: ${JSON.stringify(sample)}`,
      );
    }

    // Rule-file (#) damaged and duplicate markers.
    assert.throws(
      () => parseBlock("# cli-harness:begin sha256=short\n# cli-harness:end\n", { comment: "#" }),
      (err) => err?.code === "ERR_BLOCK_DAMAGED",
    );
    const ruleBlock = formatBlock("prefix_rule()", { comment: "#" }).text;
    assert.throws(
      () => parseBlock(`${ruleBlock}\n${ruleBlock}\n`, { comment: "#" }),
      (err) => err?.code === "ERR_BLOCK_DUPLICATE",
    );

    // Refuses insert when block exists, replace when missing, and unsafe block body content.
    assert.throws(
      () => insertBlock(`${validBlock}\n`, "second"),
      (err) => err?.code === "ERR_BLOCK_EXISTS",
    );
    assert.throws(
      () => insertBlock("# Notes\n```sh\nnever closed\n", "policy"),
      (err) => err?.code === "ERR_BLOCK_OPEN_FENCE",
    );
    assert.throws(
      () => replaceBlock("# plain\n", "new"),
      (err) => err?.code === "ERR_BLOCK_MISSING",
    );
    assert.throws(
      () => formatBlock("line\n<!-- cli-harness:end -->\n"),
      (err) => err?.code === "ERR_BLOCK_UNSAFE_CONTENT",
    );
    assert.throws(
      () => formatBlock("```js\nunclosed fence"),
      (err) => err?.code === "ERR_BLOCK_UNSAFE_CONTENT",
    );
  });
});
