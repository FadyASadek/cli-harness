import { createHash } from "node:crypto";

const BOM = "\uFEFF";
const HTML_COMMENT = "html";
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function makeBlockError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function assertString(value, name) {
  if (typeof value !== "string") {
    throw new TypeError(`${name} must be a string`);
  }
}

export function withBlockFilePath(filePath, run) {
  try {
    return run();
  } catch (err) {
    if (err?.code?.startsWith("ERR_BLOCK_")) err.message = `${filePath}: ${err.message}`;
    throw err;
  }
}

function normalizeCommentStyle(comment) {
  if (comment === undefined || comment === null || comment === HTML_COMMENT || comment === "<!--") {
    return HTML_COMMENT;
  }
  if (typeof comment !== "string" || comment.trim().length === 0 || /[\r\n\0]/.test(comment)) {
    throw new TypeError("comment style must be 'html' or a non-empty single-line comment prefix");
  }
  return comment;
}

function buildMarkerMatchers(style) {
  if (style === HTML_COMMENT) {
    return {
      beginLine: (hash) => `<!-- cli-harness:begin sha256=${hash} -->`,
      endLine: () => "<!-- cli-harness:end -->",
      prefixRe: /^<!--\s*cli-harness:(?:begin|end)(?:\b|$)/,
      beginRe: /^<!-- cli-harness:begin sha256=([0-9a-f]{64}) -->$/,
      endRe: /^<!-- cli-harness:end -->$/,
    };
  }
  const escaped = escapeRegExp(style);
  return {
    beginLine: (hash) => `${style} cli-harness:begin sha256=${hash}`,
    endLine: () => `${style} cli-harness:end`,
    prefixRe: new RegExp(`^${escaped}\\s*cli-harness:(?:begin|end)(?:\\b|$)`),
    beginRe: new RegExp(`^${escaped} cli-harness:begin sha256=([0-9a-f]{64})$`),
    endRe: new RegExp(`^${escaped} cli-harness:end$`),
  };
}

function canonicalizeBody(content) {
  assertString(content, "content");
  const normalized = content.replaceAll("\r\n", "\n");
  if (normalized === "") return "";
  return normalized.endsWith("\n") ? normalized : `${normalized}\n`;
}

export function hashBlockContent(content) {
  const canonical = canonicalizeBody(content);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function detectEol(text) {
  assertString(text, "text");
  const newlineIndex = text.indexOf("\n");
  if (newlineIndex === -1) return "\n";
  return newlineIndex > 0 && text[newlineIndex - 1] === "\r" ? "\r\n" : "\n";
}

function splitLinesWithOffsets(text, startOffset) {
  const lines = [];
  let cursor = startOffset;
  let lineNumber = 1;

  while (cursor <= text.length) {
    if (cursor === text.length) {
      break;
    }
    const lfIndex = text.indexOf("\n", cursor);
    if (lfIndex === -1) {
      lines.push({
        lineNumber,
        start: cursor,
        textEnd: text.length,
        eolEnd: text.length,
        content: text.slice(cursor),
        eol: "",
      });
      break;
    }
    const isCrlf = lfIndex > cursor && text[lfIndex - 1] === "\r";
    const textEnd = isCrlf ? lfIndex - 1 : lfIndex;
    lines.push({
      lineNumber,
      start: cursor,
      textEnd,
      eolEnd: lfIndex + 1,
      content: text.slice(cursor, textEnd),
      eol: isCrlf ? "\r\n" : "\n",
    });
    cursor = lfIndex + 1;
    lineNumber += 1;
  }
  return lines;
}

function updateFenceState(fenceState, lineText) {
  if (fenceState === null) {
    const openMatch = FENCE_OPEN_RE.exec(lineText);
    if (!openMatch) return null;
    const marker = openMatch[1];
    const info = openMatch[2];
    if (marker[0] === "`" && info.includes("`")) return null;
    return { char: marker[0], length: marker.length };
  }

  const closeRe = new RegExp(`^ {0,3}${escapeRegExp(fenceState.char)}{${fenceState.length},}[ \\t]*$`);
  if (closeRe.test(lineText)) {
    return null;
  }
  return fenceState;
}

function classifyMarkerLine(line, matchers) {
  if (!matchers.prefixRe.test(line.content)) return null;
  const beginMatch = matchers.beginRe.exec(line.content);
  if (beginMatch) {
    return { kind: "begin", hash: beginMatch[1], line };
  }
  if (matchers.endRe.test(line.content)) {
    return { kind: "end", line };
  }
  throw makeBlockError(
    "ERR_BLOCK_DAMAGED",
    `Damaged cli-harness marker on line ${line.lineNumber}: ${line.content}`,
  );
}

function scanMarkers(text, startOffset, matchers) {
  const lines = splitLinesWithOffsets(text, startOffset);
  const markers = [];
  let fenceState = null;

  for (const line of lines) {
    const nextFence = updateFenceState(fenceState, line.content);
    if (fenceState !== null || nextFence !== null) {
      fenceState = nextFence;
      continue;
    }
    const found = classifyMarkerLine(line, matchers);
    if (found) markers.push(found);
  }
  return { markers, endsInsideFence: fenceState !== null };
}

function validateMarkerSequence(markers) {
  if (markers.length === 0) return null;
  if (markers.length === 1) {
    const only = markers[0];
    const detail = only.kind === "begin" ? "Unclosed cli-harness begin marker" : "Unexpected cli-harness end marker without begin";
    throw makeBlockError("ERR_BLOCK_DAMAGED", `${detail} on line ${only.line.lineNumber}`);
  }
  if (markers.length > 2) {
    throw makeBlockError(
      "ERR_BLOCK_DUPLICATE",
      `Duplicate cli-harness markers detected (extra ${markers[2].kind} marker on line ${markers[2].line.lineNumber})`,
    );
  }
  const [first, second] = markers;
  if (first.kind === "begin" && second.kind === "begin") {
    throw makeBlockError(
      "ERR_BLOCK_DUPLICATE",
      `Duplicate cli-harness begin marker on line ${second.line.lineNumber}`,
    );
  }
  if (first.kind === "end" && second.kind === "end") {
    throw makeBlockError(
      "ERR_BLOCK_DUPLICATE",
      `Duplicate cli-harness end marker on line ${second.line.lineNumber}`,
    );
  }
  if (first.kind !== "begin" || second.kind !== "end") {
    throw makeBlockError(
      "ERR_BLOCK_DAMAGED",
      `Out-of-order cli-harness markers (end on line ${first.line.lineNumber}, begin on line ${second.line.lineNumber})`,
    );
  }
  return { begin: first, end: second };
}

export function formatBlock(content, options = {}) {
  const style = normalizeCommentStyle(options.comment);
  const eol = options.eol ?? "\n";
  if (eol !== "\n" && eol !== "\r\n") {
    throw new TypeError("eol must be '\\n' or '\\r\\n'");
  }

  const canonical = canonicalizeBody(content);
  const matchers = buildMarkerMatchers(style);
  let scan;
  try {
    scan = scanMarkers(canonical, 0, matchers);
  } catch (err) {
    throw makeBlockError("ERR_BLOCK_UNSAFE_CONTENT", `Block content contains a cli-harness marker line: ${err.message}`);
  }
  if (scan.markers.length > 0) {
    throw makeBlockError(
      "ERR_BLOCK_UNSAFE_CONTENT",
      `Block content cannot contain unescaped cli-harness markers (line ${scan.markers[0].line.lineNumber})`,
    );
  }
  if (scan.endsInsideFence) {
    throw makeBlockError("ERR_BLOCK_UNSAFE_CONTENT", "Block content leaves a Markdown code fence unclosed");
  }

  const hash = hashBlockContent(canonical);
  const bodyWithEol = eol === "\r\n" ? canonical.replaceAll("\n", "\r\n") : canonical;
  const text = `${matchers.beginLine(hash)}${eol}${bodyWithEol}${matchers.endLine()}`;
  return { text, hash };
}

export function parseBlock(text, options = {}) {
  assertString(text, "text");
  const style = normalizeCommentStyle(options.comment);
  const matchers = buildMarkerMatchers(style);
  const hasBom = text.startsWith(BOM);
  const contentStart = hasBom ? 1 : 0;
  const eol = detectEol(text);

  const { markers, endsInsideFence } = scanMarkers(text, contentStart, matchers);
  const pair = validateMarkerSequence(markers);
  if (pair === null) {
    return { found: false, hasBom, eol, endsInsideFence };
  }

  const rawInner = text.slice(pair.begin.line.eolEnd, pair.end.line.start);
  const actualHash = hashBlockContent(rawInner);
  return {
    found: true,
    hasBom,
    eol,
    declaredHash: pair.begin.hash,
    actualHash,
    intact: pair.begin.hash === actualHash,
    content: rawInner.replaceAll("\r\n", "\n"),
    startOffset: pair.begin.line.start,
    endOffset: pair.end.line.textEnd,
    beginLine: pair.begin.line.lineNumber,
    endLine: pair.end.line.lineNumber,
  };
}

export function insertBlock(text, content, options = {}) {
  const parsed = parseBlock(text, options);
  if (parsed.found) {
    throw makeBlockError(
      "ERR_BLOCK_EXISTS",
      `Cannot insert cli-harness block: a block already exists on lines ${parsed.beginLine}-${parsed.endLine}`,
    );
  }
  if (parsed.endsInsideFence) {
    // A block written inside a fence would not be found again and would be added on every install.
    throw makeBlockError("ERR_BLOCK_OPEN_FENCE", "Cannot add the cli-harness block: the file ends inside an unclosed code fence");
  }
  const eol = options.eol ?? parsed.eol;
  const formatted = formatBlock(content, { comment: options.comment, eol });
  const prefix = parsed.hasBom ? BOM : "";
  const bodyWithoutBom = parsed.hasBom ? text.slice(1) : text;

  if (bodyWithoutBom.length === 0) {
    return { text: `${prefix}${formatted.text}${eol}`, hash: formatted.hash };
  }
  if (bodyWithoutBom.endsWith("\n")) {
    return { text: `${text}${eol}${formatted.text}${eol}`, hash: formatted.hash };
  }
  return { text: `${text}${eol}${formatted.text}`, hash: formatted.hash };
}

export function replaceBlock(text, content, options = {}) {
  const parsed = parseBlock(text, options);
  if (!parsed.found) {
    throw makeBlockError("ERR_BLOCK_MISSING", "Cannot replace cli-harness block: no existing block found");
  }
  const eol = options.eol ?? parsed.eol;
  const formatted = formatBlock(content, { comment: options.comment, eol });
  const updated = `${text.slice(0, parsed.startOffset)}${formatted.text}${text.slice(parsed.endOffset)}`;
  return {
    text: updated,
    hash: formatted.hash,
    previousHash: parsed.declaredHash,
    wasIntact: parsed.intact,
  };
}

function stripOneLeadingEol(text) {
  if (text.startsWith("\r\n")) return text.slice(2);
  if (text.startsWith("\n")) return text.slice(1);
  return text;
}

function stripOneTrailingEol(text) {
  if (text.endsWith("\r\n")) return text.slice(0, -2);
  if (text.endsWith("\n")) return text.slice(0, -1);
  return text;
}

function endsWithTwoEols(text) {
  return /\r?\n\r?\n$/.test(text);
}

export function removeBlock(text, options = {}) {
  const parsed = parseBlock(text, options);
  if (!parsed.found) {
    return { text, removed: false, previousHash: null, wasIntact: true };
  }

  const before = text.slice(0, parsed.startOffset);
  const after = stripOneLeadingEol(text.slice(parsed.endOffset));
  const beforeBody = parsed.hasBom ? before.slice(1) : before;

  if (after.length === 0) {
    const trimmedBefore = beforeBody.length > 0 ? stripOneTrailingEol(before) : before;
    return {
      text: trimmedBefore,
      removed: true,
      previousHash: parsed.declaredHash,
      wasIntact: parsed.intact,
    };
  }

  const adjustedBefore =
    beforeBody.length > 0 && endsWithTwoEols(beforeBody) ? stripOneTrailingEol(before) : before;
  return {
    text: `${adjustedBefore}${after}`,
    removed: true,
    previousHash: parsed.declaredHash,
    wasIntact: parsed.intact,
  };
}
