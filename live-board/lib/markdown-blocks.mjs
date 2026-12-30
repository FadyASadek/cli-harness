const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const THEMATIC_BREAK_RE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE_LINE_RE = /^ {0,3}>/;
const TABLE_PIPE_START_RE = /^ {0,3}\|/;
const TABLE_DELIMITER_RE = /^ {0,3}\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/;
const WAITING_HEADING_RE = /^waiting\s+on\s+you\s*:?$/i;
const WAITING_INLINE_RE = /^ {0,3}(?:[-*+]\s+)?(?:\*\*)?waiting\s+on\s+you(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.*)$/i;
const NONE_VALUE_RE = /^(?:none|\(none\)|n\/a|nothing|-|—|--)\.?$/i;
const CHECKBOX_LINE_RE = /^[ \t]*[-*+]\s+\[([ xX~])\]\s+(.*)$/;
const NUMBERED_LINE_RE = /^[ \t]*\d+[.)]\s+(.*)$/;
const BULLET_LINE_RE = /^[ \t]*[-*+]\s+(.*)$/;

// Linear-time bold stripper avoids regex backtracking on adversarial lines.
export function stripBoldMarkers(text) {
  let out = "";
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf("**", cursor);
    if (open === -1) {
      out += text.slice(cursor);
      break;
    }
    const close = text.indexOf("**", open + 2);
    if (close === -1) {
      out += text.slice(cursor);
      break;
    }
    if (close === open + 2) {
      out += text.slice(cursor, close + 2);
      cursor = close + 2;
      continue;
    }
    out += text.slice(cursor, open) + text.slice(open + 2, close);
    cursor = close + 2;
  }
  return out;
}

export function matchFenceOpen(rawLine) {
  const match = FENCE_OPEN_RE.exec(rawLine);
  if (!match) return null;
  const run = match[1];
  const info = match[2];
  // CommonMark 4.5: backtick fence info strings cannot contain backticks.
  if (run[0] === "`" && info.includes("`")) return null;
  return { char: run[0], length: run.length };
}

export function isFenceClose(rawLine, fence) {
  if (!fence) return false;
  let index = 0;
  while (index < rawLine.length && index < 3 && rawLine[index] === " ") index += 1;
  let runLen = 0;
  while (index < rawLine.length && rawLine[index] === fence.char) {
    runLen += 1;
    index += 1;
  }
  if (runLen < fence.length) return false;
  while (index < rawLine.length) {
    if (rawLine[index] !== " " && rawLine[index] !== "\t") return false;
    index += 1;
  }
  return true;
}

function cleanHeadingText(raw) {
  const withoutTrailingHashes = raw.trim().replace(/[ \t]+#+[ \t]*$/, "");
  return stripBoldMarkers(withoutTrailingHashes).replace(/`([^`\r\n]+)`/g, "$1").trim();
}

export function matchAtxHeading(rawLine) {
  const match = ATX_HEADING_RE.exec(rawLine);
  if (!match) return null;
  const trimmedStart = rawLine.trimStart();
  if (trimmedStart.length > match[1].length) {
    const afterHashes = trimmedStart[match[1].length];
    if (afterHashes !== " " && afterHashes !== "\t") return null;
  }
  return { level: match[1].length, text: cleanHeadingText(match[2] ?? "") };
}

export function extractStandaloneBoldHeading(rawLine) {
  if (!/^ {0,3}\*\*/.test(rawLine)) return null;
  const trimmed = rawLine.trim();
  const withoutColon = trimmed.endsWith(":") ? trimmed.slice(0, -1).trimEnd() : trimmed;
  if (!withoutColon.endsWith("**") || withoutColon.length <= 4) return null;
  const inner = withoutColon.slice(2, -2);
  if (inner.includes("**")) return null;
  const cleaned = inner.replace(/`([^`\r\n]+)`/g, "$1").trim();
  return cleaned || null;
}

export function isWaitingHeadingText(headingText) {
  return WAITING_HEADING_RE.test(headingText);
}

export function matchWaitingInline(rawLine) {
  const match = WAITING_INLINE_RE.exec(rawLine);
  if (!match) return null;
  return { value: stripBoldMarkers(match[1]).trim() };
}

export function isNoneMarker(text) {
  const cleaned = stripBoldMarkers(text).trim();
  return cleaned.length === 0 || NONE_VALUE_RE.test(cleaned);
}

function isTableLine(lines, index) {
  const rawLine = lines[index].rawLine;
  if (TABLE_PIPE_START_RE.test(rawLine)) return true;
  return rawLine.includes("|") && index + 1 < lines.length && TABLE_DELIMITER_RE.test(lines[index + 1].rawLine);
}

function isHardWaitingTerminator(lines, index) {
  const rawLine = lines[index].rawLine;
  return (
    matchAtxHeading(rawLine) !== null ||
    extractStandaloneBoldHeading(rawLine) !== null ||
    THEMATIC_BREAK_RE.test(rawLine) ||
    matchFenceOpen(rawLine) !== null ||
    QUOTE_LINE_RE.test(rawLine) ||
    isTableLine(lines, index)
  );
}

export function scanLinesWithOffsets(text) {
  const lines = [];
  let cursor = 0;
  while (cursor < text.length) {
    const lfIdx = text.indexOf("\n", cursor);
    if (lfIdx === -1) {
      const rawLine = text.slice(cursor);
      lines.push({
        start: cursor,
        contentEnd: text.length,
        nextStart: text.length,
        rawLine,
        trimmed: rawLine.trim(),
        eol: "",
      });
      break;
    }
    const hasCr = lfIdx > cursor && text[lfIdx - 1] === "\r";
    const contentEnd = hasCr ? lfIdx - 1 : lfIdx;
    const nextStart = lfIdx + 1;
    const rawLine = text.slice(cursor, contentEnd);
    lines.push({
      start: cursor,
      contentEnd,
      nextStart,
      rawLine,
      trimmed: rawLine.trim(),
      eol: text.slice(contentEnd, nextStart),
    });
    cursor = nextStart;
  }
  return lines;
}

export function classifyWaitingLine(rawLine, trimmed) {
  const checkbox = CHECKBOX_LINE_RE.exec(rawLine);
  if (checkbox) return { kind: "checkbox", marker: checkbox[1], text: checkbox[2].trim() };

  const numbered = NUMBERED_LINE_RE.exec(rawLine);
  if (numbered) return { kind: "numbered", text: numbered[1].trim() };

  const bullet = BULLET_LINE_RE.exec(rawLine);
  if (bullet) return { kind: "bullet", text: bullet[1].trim() };

  if (isNoneMarker(trimmed)) return { kind: "none", text: trimmed };
  return { kind: "prose", text: trimmed };
}

export function hasUnheadedContentAfter(lines, fromIndex) {
  for (let index = fromIndex; index < lines.length; index += 1) {
    if (!lines[index].trimmed) continue;
    return !isHardWaitingTerminator(lines, index);
  }
  return false;
}

function findInlineListEnd(lines, startIndex) {
  let seenItem = false;
  let inItem = false;
  let index = startIndex + 1;
  for (; index < lines.length; index += 1) {
    const { rawLine, trimmed } = lines[index];
    if (!trimmed || isHardWaitingTerminator(lines, index)) break;
    const entry = classifyWaitingLine(rawLine, trimmed);
    if (entry.kind === "bullet" || entry.kind === "numbered" || entry.kind === "checkbox") {
      seenItem = true;
      inItem = true;
      continue;
    }
    if (entry.kind === "none") {
      if (seenItem) break;
      seenItem = true;
      inItem = false;
      continue;
    }
    if (inItem) continue;
    if (!seenItem) {
      seenItem = true;
      inItem = true;
      continue;
    }
    break;
  }
  return index;
}

function advanceSectionLine(state, entry) {
  if (entry.kind === "bullet" || entry.kind === "numbered") {
    state.seenItem = true;
    state.inItem = true;
    state.pendingBlankStart = -1;
    return true;
  }
  if (entry.kind === "checkbox") {
    if (state.pendingBlankStart !== -1) return false;
    state.seenItem = true;
    state.inItem = true;
    return true;
  }
  if (entry.kind === "none") {
    if (state.seenItem && state.pendingBlankStart !== -1) return false;
    state.seenItem = true;
    state.inItem = false;
    state.pendingBlankStart = -1;
    return true;
  }
  if (state.inItem) {
    state.pendingBlankStart = -1;
    return true;
  }
  if (!state.seenItem && state.pendingBlankStart === -1) {
    state.seenItem = true;
    state.inItem = true;
    return true;
  }
  return false;
}

function findSectionBlockEnd(lines, startIndex) {
  const state = { seenItem: false, inItem: false, pendingBlankStart: -1 };
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    const { rawLine, trimmed } = lines[index];
    if (!trimmed) {
      state.inItem = false;
      if (state.pendingBlankStart === -1) state.pendingBlankStart = index;
      continue;
    }
    if (isHardWaitingTerminator(lines, index)) {
      return state.pendingBlankStart !== -1 ? state.pendingBlankStart : index;
    }
    const entry = classifyWaitingLine(rawLine, trimmed);
    if (!advanceSectionLine(state, entry)) {
      return state.pendingBlankStart !== -1 ? state.pendingBlankStart : index;
    }
  }
  return state.pendingBlankStart !== -1 ? state.pendingBlankStart : lines.length;
}

export function findWaitingRegionEnd(lines, startIndex, mode) {
  if (mode === "inline-single") return startIndex + 1;
  if (mode === "inline-list") return findInlineListEnd(lines, startIndex);
  return findSectionBlockEnd(lines, startIndex);
}
