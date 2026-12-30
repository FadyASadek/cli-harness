import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, join } from "node:path";

import { assertWritablePath } from "../../lib/paths.mjs";
import { acquireLock, releaseLockSync } from "./lock-file.mjs";
import {
  extractStandaloneBoldHeading,
  findWaitingRegionEnd,
  hasUnheadedContentAfter,
  isFenceClose,
  isWaitingHeadingText,
  matchAtxHeading,
  matchFenceOpen,
  matchWaitingInline,
  scanLinesWithOffsets,
} from "./markdown-blocks.mjs";

const IS_WINDOWS = process.platform === "win32";
const PRIVATE_FILE_MODE = 0o600;
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const MAX_SYNC_RETRIES = 12;

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function safeUnlink(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Temp file may already be gone.
  }
}

function decodeUtf8Strict(rawBuffer) {
  if (
    rawBuffer.length >= 2 &&
    ((rawBuffer[0] === 0xff && rawBuffer[1] === 0xfe) || (rawBuffer[0] === 0xfe && rawBuffer[1] === 0xff))
  ) {
    throw new Error("Checklist file uses UTF-16 encoding (BOM detected); only UTF-8 files are supported.");
  }

  const hasBom =
    rawBuffer.length >= 3 && rawBuffer[0] === 0xef && rawBuffer[1] === 0xbb && rawBuffer[2] === 0xbf;
  const bodyBuf = hasBom ? rawBuffer.subarray(3) : rawBuffer;

  try {
    return { hasBom, text: STRICT_UTF8_DECODER.decode(bodyBuf) };
  } catch {
    throw new Error("Checklist file contains invalid UTF-8 bytes; refusing to modify.");
  }
}

function detectEol(text) {
  const firstLf = text.indexOf("\n");
  if (firstLf > 0 && text[firstLf - 1] === "\r") return "\r\n";
  return "\n";
}

function findFirstWaitingTarget(lines) {
  let activeFence = null;
  for (let index = 0; index < lines.length; index += 1) {
    const { rawLine } = lines[index];
    if (activeFence) {
      if (isFenceClose(rawLine, activeFence)) activeFence = null;
      continue;
    }
    const openedFence = matchFenceOpen(rawLine);
    if (openedFence) {
      activeFence = openedFence;
      continue;
    }

    const heading = matchAtxHeading(rawLine);
    if (heading && isWaitingHeadingText(heading.text)) {
      return { kind: "section", index };
    }

    const boldHeading = extractStandaloneBoldHeading(rawLine);
    if (boldHeading !== null && isWaitingHeadingText(boldHeading)) {
      return { kind: "section", index };
    }

    const inlineMatch = matchWaitingInline(rawLine);
    if (inlineMatch) {
      return { kind: inlineMatch.value.length === 0 ? "inline-list" : "inline-single", index };
    }
  }
  return null;
}

export function normalizeWaitingItems(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new Error("At least one --item value is required.");
  }
  const normalized = [];
  for (const raw of rawItems) {
    const singleLine = String(raw ?? "").replace(/\r\n|\r|\n/g, " ").trim();
    if (!singleLine) {
      throw new Error("Waiting item text cannot be empty.");
    }
    normalized.push(singleLine);
  }
  return normalized;
}

function formatWaitingBody(items, eol, indent = "") {
  if (items.length === 0) return `${indent}- None`;
  return items.map((entry, index) => `${indent}${index + 1}. ${entry}`).join(eol);
}

function appendWaitingSection(text, items, eol) {
  const body = formatWaitingBody(items, eol);
  if (text.length === 0) return `## Waiting on you${eol}${body}${eol}`;
  if (text.endsWith(`${eol}${eol}`)) return `${text}## Waiting on you${eol}${body}${eol}`;
  if (text.endsWith(eol)) return `${text}${eol}## Waiting on you${eol}${body}${eol}`;
  return `${text}${eol}${eol}## Waiting on you${eol}${body}${eol}`;
}

function replaceExistingWaitingTarget(text, lines, target, { items, eol }) {
  const endIdx = findWaitingRegionEnd(lines, target.index, target.kind);
  const tailStart = endIdx < lines.length ? lines[endIdx].start : text.length;
  const atEof = endIdx >= lines.length;

  if (target.kind === "inline-single" || target.kind === "inline-list") {
    const unheadedFollower = hasUnheadedContentAfter(lines, endIdx);
    const trailingEol = atEof && !text.endsWith("\n") ? "" : eol;
    const replacement = unheadedFollower
      ? `Waiting on you:${eol}${formatWaitingBody(items, eol, "  ")}${trailingEol}`
      : `## Waiting on you${eol}${formatWaitingBody(items, eol)}${trailingEol}`;
    return text.slice(0, lines[target.index].start) + replacement + text.slice(tailStart);
  }

  const headingLine = lines[target.index];
  const headingSeparator = headingLine.eol ? "" : eol;
  const trailingEol = atEof && !text.endsWith("\n") && headingLine.eol ? "" : eol;
  return (
    text.slice(0, headingLine.nextStart) +
    headingSeparator +
    formatWaitingBody(items, eol) +
    trailingEol +
    text.slice(tailStart)
  );
}

export function rewriteWaitingSection(rawBuffer, items) {
  const { hasBom, text } = decodeUtf8Strict(rawBuffer);
  const eol = detectEol(text);
  const lines = scanLinesWithOffsets(text);
  const target = findFirstWaitingTarget(lines);

  const updatedText = target
    ? replaceExistingWaitingTarget(text, lines, target, { items, eol })
    : appendWaitingSection(text, items, eol);

  const encoded = Buffer.from(updatedText, "utf8");
  return hasBom ? Buffer.concat([UTF8_BOM, encoded]) : encoded;
}

function readExistingBytesAndStat(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      throw new Error(`Checklist path is not a file: ${filePath}`);
    }
    return { stat, raw: fs.readFileSync(filePath) };
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new Error(`Checklist file does not exist: ${filePath}`);
    }
    throw err;
  }
}

function hasFileChanged(before, check) {
  return (
    check.stat.size !== before.stat.size ||
    check.stat.mtimeMs !== before.stat.mtimeMs ||
    !check.raw.equals(before.raw)
  );
}

function writeTempWithMode(tmpPath, updated, statMode) {
  const mode = !IS_WINDOWS && typeof statMode === "number" ? (statMode & 0o777) || PRIVATE_FILE_MODE : PRIVATE_FILE_MODE;
  fs.writeFileSync(tmpPath, updated, { mode });
  if (!IS_WINDOWS) {
    fs.chmodSync(tmpPath, mode);
  }
}

export async function syncChecklistWaitingFile(filePath, items, options = {}) {
  const { env = process.env } = options;
  assertWritablePath(filePath, env);

  const lock = await acquireLock(`${filePath}.lock`, { waitMs: 5_000, staleMs: 30_000, env });
  if (!lock) {
    throw new Error(`Timed out waiting for checklist lock: ${filePath}`);
  }

  const dir = dirname(filePath);
  const fileBase = basename(filePath);

  try {
    for (let attempt = 0; attempt <= MAX_SYNC_RETRIES; attempt += 1) {
      const before = readExistingBytesAndStat(filePath);
      const updated = rewriteWaitingSection(before.raw, items);
      const tmpPath = join(dir, `.${fileBase}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);

      try {
        writeTempWithMode(tmpPath, updated, before.stat.mode);

        // Re-verify before rename so an external editor's concurrent save is never overwritten.
        const check = readExistingBytesAndStat(filePath);
        if (hasFileChanged(before, check)) {
          safeUnlink(tmpPath);
          if (attempt >= MAX_SYNC_RETRIES) {
            throw new Error("Checklist file changed concurrently too many times.");
          }
          await delay(15);
          continue;
        }

        fs.renameSync(tmpPath, filePath);
        return { bytesWritten: updated.length };
      } catch (err) {
        safeUnlink(tmpPath);
        if (RETRYABLE_RENAME_CODES.has(err?.code) && attempt < MAX_SYNC_RETRIES) {
          await delay(15 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  } finally {
    releaseLockSync(lock);
  }
}
