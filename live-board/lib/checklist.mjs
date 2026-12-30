import fs from "node:fs";
import { basename, resolve } from "node:path";

import {
  classifyWaitingLine,
  extractStandaloneBoldHeading,
  findWaitingRegionEnd,
  isFenceClose,
  isNoneMarker,
  isWaitingHeadingText,
  matchAtxHeading,
  matchFenceOpen,
  matchWaitingInline,
  scanLinesWithOffsets,
  stripBoldMarkers,
} from "./markdown-blocks.mjs";

const IS_WINDOWS = process.platform === "win32";
const MAX_CHECKLIST_BYTES = 4 * 1024 * 1024;
const CHECKBOX_RE = /^([ \t]*)[-*+]\s+\[([ xX~])\]\s+(.*)$/;
const SESSION_HEADER_RE = /(?:^|[\s.(])(?:\*\*)?session(?:\*\*)?\s*:\s*(?:\*\*)?\s*["“]([^"”\r\n]+)["”]/i;
const NOW_HASH_RE = /\bnow\s+`?([0-9a-f]{7,40})`?(?![0-9a-zA-Z_-])/i;
const BACKTICK_HASH_RE = /`([0-9a-f]{7,40})`/g;
const BARE_HASH_RE = /(?:^|[^0-9a-zA-Z_/-])([0-9a-f]{7,40})(?![0-9a-zA-Z_/-])/g;
const PUSHED_RE = /\bpushed\b/i;
const NOT_PUSHED_RE = /\bnot\s+pushed\b/i;
const LOCAL_COMMIT_RE = /\blocal(?:\s+fixup)?\s+commits?\b|(?:^|[,;(]\s*)local(?:\s*[,;.)]|$)/i;

const checklistCache = new Map();

export function normalizePathKey(targetPath) {
  const resolved = resolve(targetPath);
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
}

function parseCheckboxState(marker) {
  if (marker === "x" || marker === "X") return "done";
  if (marker === "~") return "in_progress";
  return "pending";
}

function computeIndentWidth(leadingWhitespace) {
  let width = 0;
  for (let index = 0; index < leadingWhitespace.length; index += 1) {
    width += leadingWhitespace[index] === "\t" ? 2 : 1;
  }
  return width;
}

function resolveDepth(indentWidth, indentStack) {
  while (indentStack.length > 0 && indentStack[indentStack.length - 1] >= indentWidth) {
    indentStack.pop();
  }
  const depth = indentStack.length;
  indentStack.push(indentWidth);
  return depth;
}

function looksLikeHash(candidate, requireLetter) {
  if (!/[0-9]/.test(candidate)) return false;
  if (requireLetter && !/[a-f]/.test(candidate)) return false;
  return true;
}

function extractCommitHash(text) {
  const nowMatch = NOW_HASH_RE.exec(text);
  if (nowMatch && looksLikeHash(nowMatch[1], false)) return nowMatch[1];

  let firstMatch = null;
  let firstIndex = Infinity;

  BACKTICK_HASH_RE.lastIndex = 0;
  for (const match of text.matchAll(BACKTICK_HASH_RE)) {
    if (looksLikeHash(match[1], false)) {
      firstMatch = match[1];
      firstIndex = match.index;
      break;
    }
  }

  BARE_HASH_RE.lastIndex = 0;
  for (const match of text.matchAll(BARE_HASH_RE)) {
    if (match.index < firstIndex && looksLikeHash(match[1], true)) {
      firstMatch = match[1];
      break;
    }
  }
  return firstMatch;
}

function extractPublishState(text, state, commit) {
  if (state === "pending" && !commit) return null;
  const hasLocal = LOCAL_COMMIT_RE.exec(text);
  const hasPushed = !NOT_PUSHED_RE.test(text) ? PUSHED_RE.exec(text) : null;
  if (hasPushed && hasLocal) {
    return hasPushed.index >= hasLocal.index ? "pushed" : "local";
  }
  if (hasPushed) return "pushed";
  if (hasLocal) return "local";
  return null;
}

function buildCheckboxItem(checkboxMatch, indentStack) {
  const state = parseCheckboxState(checkboxMatch[2]);
  const depth = resolveDepth(computeIndentWidth(checkboxMatch[1]), indentStack);
  const rawText = checkboxMatch[3].trim();
  const plainText = stripBoldMarkers(rawText);
  const commit = extractCommitHash(rawText);
  const publish = extractPublishState(plainText, state, commit);
  return { state, text: plainText, depth, commit, publish };
}

function pushWaitingItem(state, waiting, rawText, allowNone) {
  state.pendingNone = null;
  const content = stripBoldMarkers(rawText).trim();
  if (allowNone && isNoneMarker(content)) {
    state.hasOpenItem = false;
    state.skipContinuation = false;
    state.pendingNone = content;
    return;
  }
  if (content.length > 0) {
    waiting.push(content);
    state.hasOpenItem = true;
    state.skipContinuation = false;
  }
}

function consumeWaitingProse(state, waiting, trimmed) {
  const content = stripBoldMarkers(trimmed).trim();
  if (!content || state.skipContinuation) return;

  if (state.pendingNone !== null) {
    const combined = `${state.pendingNone} ${content}`;
    state.pendingNone = null;
    if (!isNoneMarker(combined)) {
      waiting.push(combined);
      state.hasOpenItem = true;
    }
    return;
  }

  if (state.hasOpenItem && waiting.length > 0) {
    waiting[waiting.length - 1] = `${waiting[waiting.length - 1]} ${content}`;
    return;
  }
  pushWaitingItem(state, waiting, content, true);
}

function parseWaitingRegionLines(lines, startIndex, endIndex, waiting) {
  const state = { hasOpenItem: false, skipContinuation: false, pendingNone: null };
  for (let index = startIndex; index < endIndex; index += 1) {
    const { rawLine, trimmed } = lines[index];
    if (!trimmed) {
      state.hasOpenItem = false;
      state.skipContinuation = false;
      state.pendingNone = null;
      continue;
    }

    const entry = classifyWaitingLine(rawLine, trimmed);
    if (entry.kind === "checkbox") {
      if (parseCheckboxState(entry.marker) === "done") {
        state.pendingNone = null;
        state.hasOpenItem = false;
        state.skipContinuation = true;
      } else {
        pushWaitingItem(state, waiting, entry.text, true);
      }
    } else if (entry.kind === "numbered") {
      pushWaitingItem(state, waiting, entry.text, false);
    } else if (entry.kind === "bullet") {
      pushWaitingItem(state, waiting, entry.text, true);
    } else {
      consumeWaitingProse(state, waiting, trimmed);
    }
  }
}

function finalizeGroups(rawGroups, fallbackTitle) {
  const populated = [];
  for (const group of rawGroups) {
    if (group.items.length === 0) continue;
    populated.push({ title: group.title || fallbackTitle || "Tasks", items: group.items });
  }
  return populated;
}

function consumeWaitingSection(lines, startIndex, waiting, parser) {
  const endIndex = findWaitingRegionEnd(lines, startIndex, "section");
  parseWaitingRegionLines(lines, startIndex + 1, endIndex, waiting);
  parser.currentGroup = null;
  parser.indentStack = [];
  return endIndex - 1;
}

function startGroup(parser, groupTitle) {
  parser.inHeader = false;
  parser.currentGroup = { title: groupTitle, items: [] };
  parser.rawGroups.push(parser.currentGroup);
  parser.indentStack = [];
}

function handleHeadingOrWaiting(lines, index, parser) {
  const { rawLine } = lines[index];
  const heading = matchAtxHeading(rawLine);
  if (heading) {
    if (heading.level === 1 && parser.title === null) {
      parser.title = heading.text;
      return index;
    }
    parser.inHeader = false;
    if (isWaitingHeadingText(heading.text)) {
      return consumeWaitingSection(lines, index, parser.waiting, parser);
    }
    startGroup(parser, heading.text);
    return index;
  }

  const boldHeading = extractStandaloneBoldHeading(rawLine);
  if (boldHeading !== null) {
    parser.inHeader = false;
    if (isWaitingHeadingText(boldHeading)) {
      return consumeWaitingSection(lines, index, parser.waiting, parser);
    }
    startGroup(parser, boldHeading);
    return index;
  }

  const inlineWaiting = matchWaitingInline(rawLine);
  if (!inlineWaiting) return null;
  parser.inHeader = false;
  if (inlineWaiting.value.length === 0) {
    const endIndex = findWaitingRegionEnd(lines, index, "inline-list");
    parseWaitingRegionLines(lines, index + 1, endIndex, parser.waiting);
    return endIndex - 1;
  }
  if (!isNoneMarker(inlineWaiting.value)) {
    parser.waiting.push(inlineWaiting.value);
  }
  return index;
}

export function parseChecklist(markdown) {
  if (typeof markdown !== "string" || markdown.length === 0) {
    return { title: null, sessionName: null, groups: [], waiting: [] };
  }

  const lines = scanLinesWithOffsets(markdown);
  const parser = {
    title: null,
    sessionName: null,
    inHeader: true,
    activeFence: null,
    rawGroups: [],
    currentGroup: null,
    indentStack: [],
    waiting: [],
  };

  for (let index = 0; index < lines.length; index += 1) {
    const { rawLine, trimmed } = lines[index];
    if (parser.activeFence) {
      if (isFenceClose(rawLine, parser.activeFence)) parser.activeFence = null;
      continue;
    }
    const openedFence = matchFenceOpen(rawLine);
    if (openedFence) {
      parser.activeFence = openedFence;
      continue;
    }

    const handledIndex = handleHeadingOrWaiting(lines, index, parser);
    if (handledIndex !== null) {
      index = handledIndex;
      continue;
    }

    const checkboxMatch = CHECKBOX_RE.exec(rawLine);
    if (checkboxMatch) {
      parser.inHeader = false;
      if (!parser.currentGroup) startGroup(parser, parser.title || "");
      parser.currentGroup.items.push(buildCheckboxItem(checkboxMatch, parser.indentStack));
      continue;
    }

    if (parser.inHeader && parser.sessionName === null) {
      const sessionMatch = SESSION_HEADER_RE.exec(trimmed);
      if (sessionMatch) parser.sessionName = sessionMatch[1].trim();
    }
  }

  return {
    title: parser.title,
    sessionName: parser.sessionName,
    groups: finalizeGroups(parser.rawGroups, parser.title),
    waiting: parser.waiting,
  };
}

export function mergeChecklists(parsedList) {
  const groups = [];
  const waiting = [];
  const seenWaiting = new Set();

  for (const parsed of parsedList) {
    if (!parsed) continue;
    for (const group of parsed.groups) {
      if (group.items.length > 0) {
        groups.push({ title: group.title, items: group.items });
      }
    }
    for (const entry of parsed.waiting) {
      if (!seenWaiting.has(entry)) {
        seenWaiting.add(entry);
        waiting.push(entry);
      }
    }
  }
  return { groups, waiting };
}

export function pruneChecklistCache(seenPathKeys, dirPrefixKeys) {
  for (const cachedKey of checklistCache.keys()) {
    const insideScanned = dirPrefixKeys.some((prefix) => cachedKey.startsWith(prefix));
    if (insideScanned && !seenPathKeys.has(cachedKey)) {
      checklistCache.delete(cachedKey);
    }
  }
}

export function readChecklistFile(filePath) {
  const cacheKey = normalizePathKey(filePath);
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    checklistCache.delete(cacheKey);
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_CHECKLIST_BYTES) {
    checklistCache.delete(cacheKey);
    return null;
  }

  const cached = checklistCache.get(cacheKey);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.value;
  }

  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    checklistCache.delete(cacheKey);
    return null;
  }

  const fileName = basename(filePath);
  const slug = fileName.toLowerCase().endsWith(".md") ? fileName.slice(0, -3) : fileName;
  const value = {
    path: filePath,
    slug,
    mtimeMs: stat.mtimeMs,
    birthtimeMs: stat.birthtimeMs || stat.mtimeMs,
    parsed: parseChecklist(content),
  };
  checklistCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  return value;
}
