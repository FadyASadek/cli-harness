#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';

const BINARY_SNIFF_BYTES = 8000;
const BINARY_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const ALLOW_UUID_MARKER = 'privacy-scan: allow';
const REDACTED = '[REDACTED]';
const MASKED_PATH_USER = '***';

const ALLOWED_PATH_USERS = new Set([
  'you',
  'your-name',
  'yourname',
  'user',
  'username',
  'name',
  'runner',
  'public',
  'default',
  'shared',
]);

const PLACEHOLDER_USER_RE = /^<[^>]+>$|^%[A-Za-z0-9_]+%$|^\$\{?(?:HOME|USER|USERNAME|USERPROFILE)\}?$/i;
const WINDOWS_HOME_RE = /(?<![A-Za-z0-9_])([A-Za-z]:[\\/]+Users[\\/]+)(<[^>]+>|%[A-Za-z0-9_]+%|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|[A-Za-z0-9._-]+)/gi;
// Require line start, file://, or delimiter so URL segments like https://example.com/home/x do not match.
const POSIX_HOME_RE = /(?:^|(?<=file:\/\/)|(?<=[\s"'`=:,;([{]))(\/(?:Users|home)\/)(<[^>]+>|%[A-Za-z0-9_]+%|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|[A-Za-z0-9._-]+)/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

// Concatenate secret-shaped prefixes so this file passes its own scan.
const PRIVATE_KEY_RE = new RegExp('-----' + 'BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----');
const TOKEN_RULES = [
  { id: 'token-github', pattern: new RegExp('\\b(?:' + 'gh' + '[pousr]_[A-Za-z0-9]{20,}|' + 'github_' + 'pat_[A-Za-z0-9_]{22,})\\b', 'g') },
  { id: 'token-anthropic', pattern: new RegExp('\\b' + 'sk-' + 'ant-[A-Za-z0-9_-]{20,}\\b', 'g') },
  { id: 'token-openai', pattern: new RegExp('\\b' + 'sk-' + '(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{32,})\\b', 'g') },
  { id: 'token-google', pattern: new RegExp('\\b(?:' + 'AI' + 'za[0-9A-Za-z_-]{35}|' + 'ya' + '29\\.[0-9A-Za-z_-]{20,})\\b', 'g') },
  { id: 'token-aws', pattern: new RegExp('\\b(?:' + 'AK' + 'IA|' + 'AS' + 'IA|' + 'AB' + 'IA|' + 'AC' + 'CA)[0-9A-Z]{16}\\b', 'g') },
  { id: 'token-slack', pattern: new RegExp('\\b(?:' + 'xox' + '[abposr]-[A-Za-z0-9-]{10,}|' + 'xapp' + '-[0-9]+-[A-Za-z0-9-]+)\\b', 'g') },
  { id: 'token-jwt', pattern: new RegExp('\\b' + 'ey' + 'J[A-Za-z0-9_-]{10,}\\.' + 'ey' + 'J[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b', 'g') },
];

const AI_AGENT_NAMES = '(?:claude|anthropic|openai|chatgpt|codex|gpt(?:-\\d[\\w.]*)?|gemini|copilot|cursor|windsurf|opencode|aider|cline|devin|antigravity|llm|ai\\s+assistant)';
const AI_TRAILER_RE = new RegExp('^\\s*(?:co-authored-by|assisted-by|generated-by|authored-by)\\s*:.*(?:\\b' + AI_AGENT_NAMES + '\\b|noreply@anthropic\\.com|noreply@openai\\.com|copilot@github\\.com)', 'i');
const AI_FOOTER_RE = new RegExp('^[^\\w\\n]*(?:generated|co-generated|written|authored)\\s+(?:with|by)\\s+(?:\\[?\\s*)?' + AI_AGENT_NAMES + '\\b', 'i');
const AI_EXPLICIT_TRAILER_RE = /^\s*(?:ai-assisted(?:-by)?|generated-with)\s*:/i;

class ScanError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ScanError';
  }
}

function parseCliArgs(rawArgs) {
  let parsed;
  try {
    parsed = parseArgs({
      args: rawArgs,
      options: {
        words: { type: 'string' },
        range: { type: 'string' },
        root: { type: 'string' },
        'no-history': { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (err) {
    throw new ScanError(`Invalid arguments: ${err.message}`);
  }
  const { words, range, root } = parsed.values;
  const noHistory = parsed.values['no-history'];
  if (words !== undefined && words.trim() === '') {
    throw new ScanError('Option --words requires a non-empty file path.');
  }
  if (range !== undefined) {
    validateRangeArg(range, noHistory);
  }
  if (root !== undefined && root.trim() === '') {
    throw new ScanError('Option --root requires a non-empty directory path.');
  }
  return {
    wordsPath: words === undefined ? null : path.resolve(words),
    range: range ?? null,
    rootDir: path.resolve(root ?? process.cwd()),
    noHistory,
  };
}

function validateRangeArg(range, noHistory) {
  if (noHistory) {
    throw new ScanError('Options --range and --no-history cannot be used together.');
  }
  if (range.trim() === '' || range.startsWith('-') || /[\x00-\x1f\x7f]/.test(range)) {
    throw new ScanError('Option --range must be a valid git revision or range not starting with "-".');
  }
}

function createGitEnv() {
  return { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
}

function runGitCapture(repoRoot, args) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', repoRoot, '-c', 'core.quotepath=false', ...args], {
      env: createGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks = [];
    const stderrState = { chunks: [], bytes: 0 };
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => appendCapped(stderrState, chunk));
    child.on('error', (err) => reject(new ScanError(`Failed to run git: ${err.message}`)));
    child.on('close', (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrState.chunks).toString('utf8').trim(),
      });
    });
  });
}

function appendCapped(state, chunk) {
  if (state.bytes >= MAX_STDERR_BYTES) {
    return;
  }
  const remaining = MAX_STDERR_BYTES - state.bytes;
  const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
  state.chunks.push(slice);
  state.bytes += slice.length;
}

async function resolveRepoRoot(rootDir) {
  let stats;
  try {
    stats = fs.statSync(rootDir);
  } catch (err) {
    throw new ScanError(`Cannot access root directory "${rootDir}": ${err.message}`);
  }
  if (!stats.isDirectory()) {
    throw new ScanError(`Root path "${rootDir}" is not a directory.`);
  }
  const outcome = await runGitCapture(rootDir, ['rev-parse', '--show-toplevel']);
  if (outcome.code !== 0) {
    const detail = outcome.stderr || `exit code ${outcome.code}`;
    throw new ScanError(`Not a readable git repository at "${rootDir}": ${detail}`);
  }
  return path.resolve(outcome.stdout.trim());
}

function relativeIfInside(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

async function ensureWordsFileSafe(repoRoot, wordsPath) {
  let stats;
  try {
    stats = fs.statSync(wordsPath);
  } catch (err) {
    throw new ScanError(`Cannot read word list "${wordsPath}": ${err.message}`);
  }
  if (!stats.isFile()) {
    throw new ScanError(`Word list "${wordsPath}" is not a regular file.`);
  }
  const realRepoRoot = fs.realpathSync.native(repoRoot);
  const realWordsPath = fs.realpathSync.native(wordsPath);
  const candidates = new Set();
  for (const [base, target] of [[repoRoot, wordsPath], [realRepoRoot, realWordsPath]]) {
    const rel = relativeIfInside(base, target);
    if (rel !== null) {
      candidates.add(rel.split(path.sep).join('/'));
    }
  }
  for (const posixRel of candidates) {
    await assertGitIgnoredUntracked(repoRoot, posixRel);
  }
}

async function assertGitIgnoredUntracked(repoRoot, posixRel) {
  const tracked = await runGitCapture(repoRoot, ['ls-files', '--error-unmatch', '--', posixRel]);
  if (tracked.code === 0) {
    throw new ScanError(`Word list "${posixRel}" is tracked by git; remove it from the index and ignore it.`);
  }
  if (tracked.code !== 1) {
    throw new ScanError(`git ls-files failed for word list: ${tracked.stderr || `exit code ${tracked.code}`}`);
  }
  const ignored = await runGitCapture(repoRoot, ['check-ignore', '-q', '--', posixRel]);
  if (ignored.code === 1) {
    throw new ScanError(`Word list "${posixRel}" is inside the repository and not ignored by git.`);
  }
  if (ignored.code !== 0) {
    throw new ScanError(`git check-ignore failed for word list: ${ignored.stderr || `exit code ${ignored.code}`}`);
  }
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function loadWordList(wordsPath) {
  if (wordsPath === null) {
    return [];
  }
  const content = fs.readFileSync(wordsPath, 'utf8').replace(/^\uFEFF/, '');
  const seenLower = new Set();
  const terms = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }
    const normalized = trimmed.normalize('NFC');
    const lowered = normalized.toLowerCase();
    if (!seenLower.has(lowered)) {
      seenLower.add(lowered);
      terms.push({
        lower: lowered,
        pattern: new RegExp(escapeRegExp(normalized), 'giu'),
        bytes: Buffer.from(normalized, 'utf8'),
        lowerBytes: Buffer.from(lowered, 'utf8'),
      });
    }
  }
  // Sort longest first so masking replaces full phrases before any shorter substring.
  terms.sort((left, right) => right.lower.length - left.lower.length);
  return terms;
}

function maskWords(text, terms) {
  if (terms.length === 0) {
    return text;
  }
  let masked = text.normalize('NFC');
  for (const term of terms) {
    masked = masked.replace(term.pattern, REDACTED);
  }
  return masked;
}

function findMatchingWord(text, terms) {
  if (terms.length === 0) {
    return null;
  }
  const lowered = text.normalize('NFC').toLowerCase();
  for (const term of terms) {
    if (lowered.includes(term.lower)) {
      return term;
    }
  }
  return null;
}

function maskToken(token) {
  if (token.length < 12) {
    return '***';
  }
  return `${token.slice(0, 4)}***${token.slice(-2)}`;
}

function maskUuid(uuid) {
  return `${uuid.slice(0, 4)}***${uuid.slice(-4)}`;
}

function isAllowedHomeUser(username) {
  if (/^\.+$/.test(username)) {
    return true;
  }
  if (PLACEHOLDER_USER_RE.test(username)) {
    return true;
  }
  return ALLOWED_PATH_USERS.has(username.toLowerCase());
}

function isForbiddenFileName(filePath) {
  const baseName = path.posix.basename(filePath).toLowerCase();
  return baseName.endsWith('.key') || baseName === 'auth.json' || baseName === '.env' || baseName.startsWith('.env.');
}

function buildMaskedExcerpt(text, terms) {
  const maxSpan = 72;
  const masked = maskWords(text, terms).trim().replace(/[\x00-\x1f\x7f]/g, ' ');
  const markerIndex = masked.indexOf(REDACTED);
  if (masked.length <= maxSpan || markerIndex === -1) {
    return masked.length > maxSpan ? `${masked.slice(0, maxSpan)}...` : masked;
  }
  const pad = 20;
  const sliceStart = Math.max(0, markerIndex - pad);
  const sliceEnd = Math.min(masked.length, markerIndex + REDACTED.length + pad);
  return `${sliceStart > 0 ? '...' : ''}${masked.slice(sliceStart, sliceEnd)}${sliceEnd < masked.length ? '...' : ''}`;
}

function createFindingCollector(terms) {
  const seen = new Set();
  const findings = [];
  return {
    findings,
    add(rule, location, excerpt) {
      const safeLocation = maskWords(location, terms).replace(/[\r\n]/g, ' ');
      const safeExcerpt = maskWords(excerpt, terms).replace(/[\r\n]/g, ' ');
      const key = `${rule}\0${safeLocation}\0${safeExcerpt}`;
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      findings.push({ rule, location: safeLocation, excerpt: safeExcerpt });
    },
  };
}

function isWindowsDrivePrefix(line, matchIndex) {
  if (matchIndex < 2 || !/^[A-Za-z]:$/.test(line.slice(matchIndex - 2, matchIndex))) {
    return false;
  }
  return matchIndex === 2 || !/[A-Za-z0-9_]/.test(line[matchIndex - 3]);
}

function scanHomePaths(line, location, collector, pattern) {
  pattern.lastIndex = 0;
  for (const match of line.matchAll(pattern)) {
    const [, prefix, username] = match;
    if (pattern === POSIX_HOME_RE && prefix === '/Users/' && isWindowsDrivePrefix(line, match.index)) {
      continue;
    }
    if (!isAllowedHomeUser(username)) {
      collector.add('user-home-path', location, `${prefix}${MASKED_PATH_USER}`);
    }
  }
}

function scanLineTokens(line, location, collector) {
  if (PRIVATE_KEY_RE.test(line)) {
    collector.add('private-key', location, '***PRIVATE KEY***');
  }
  for (const tokenRule of TOKEN_RULES) {
    tokenRule.pattern.lastIndex = 0;
    for (const match of line.matchAll(tokenRule.pattern)) {
      collector.add(tokenRule.id, location, maskToken(match[0]));
    }
  }
}

function scanLineUuids(line, location, collector) {
  if (line.includes(ALLOW_UUID_MARKER)) {
    return;
  }
  UUID_RE.lastIndex = 0;
  for (const match of line.matchAll(UUID_RE)) {
    collector.add('uuid', location, maskUuid(match[0]));
  }
}

function scanPrivateWordInLine(line, location, collector, terms) {
  if (findMatchingWord(line, terms) === null) {
    return;
  }
  collector.add('private-word', location, buildMaskedExcerpt(line, terms));
}

function scanTextLine(line, location, collector, terms) {
  scanHomePaths(line, location, collector, WINDOWS_HOME_RE);
  scanHomePaths(line, location, collector, POSIX_HOME_RE);
  scanLineTokens(line, location, collector);
  scanLineUuids(line, location, collector);
  scanPrivateWordInLine(line, location, collector, terms);
}

function scanMessageLine(line, location, collector, terms) {
  scanTextLine(line, location, collector, terms);
  if (AI_TRAILER_RE.test(line) || AI_FOOTER_RE.test(line) || AI_EXPLICIT_TRAILER_RE.test(line)) {
    const trailerMatch = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*:/.exec(line);
    const maskedTrailer = trailerMatch ? `${trailerMatch[1]}: ***` : '***AI attribution***';
    collector.add('ai-attribution', location, maskedTrailer);
  }
}

function scanPath(filePath, location, collector, terms) {
  if (isForbiddenFileName(filePath)) {
    collector.add('forbidden-file', location, 'forbidden file name');
  }
  scanHomePaths(filePath, location, collector, WINDOWS_HOME_RE);
  scanHomePaths(filePath, location, collector, POSIX_HOME_RE);
  scanLineTokens(filePath, location, collector);
  scanLineUuids(filePath, location, collector);
  if (findMatchingWord(filePath, terms) !== null) {
    collector.add('private-word', location, REDACTED);
  }
}

function isBinaryBuffer(buffer) {
  const limit = Math.min(BINARY_SNIFF_BYTES, buffer.length);
  return buffer.subarray(0, limit).includes(0);
}

function scanBinaryBuffer(buffer, location, collector, terms) {
  if (terms.length === 0) {
    return;
  }
  for (const term of terms) {
    if (buffer.includes(term.bytes) || buffer.includes(term.lowerBytes)) {
      collector.add('private-word', location, `${REDACTED} (binary)`);
      return;
    }
  }
  const maxTermBytes = Math.max(...terms.map((term) => Math.max(term.bytes.length, term.lowerBytes.length)));
  const overlap = Math.max(64, maxTermBytes * 4);
  for (let offset = 0; offset < buffer.length; offset += BINARY_CHUNK_BYTES) {
    const end = Math.min(buffer.length, offset + BINARY_CHUNK_BYTES + overlap);
    const decoded = buffer.subarray(offset, end).toString('utf8');
    if (findMatchingWord(decoded, terms) !== null) {
      collector.add('private-word', location, `${REDACTED} (binary)`);
      return;
    }
    if (end === buffer.length) {
      break;
    }
  }
}

function scanBlobBuffer(buffer, baseLocation, collector, terms) {
  if (isBinaryBuffer(buffer)) {
    scanBinaryBuffer(buffer, baseLocation, collector, terms);
    return;
  }
  const lines = buffer.toString('utf8').split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].endsWith('\r') ? lines[index].slice(0, -1) : lines[index];
    scanTextLine(line, `${baseLocation}:${index + 1}`, collector, terms);
  }
}

async function scanWorkingTree(repoRoot, collector, terms) {
  const outcome = await runGitCapture(repoRoot, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  if (outcome.code !== 0) {
    throw new ScanError(`git ls-files failed: ${outcome.stderr || `exit code ${outcome.code}`}`);
  }
  const entries = outcome.stdout.split('\0').filter((entry) => entry !== '');
  for (const relPosix of entries) {
    scanPath(relPosix, relPosix, collector, terms);
    scanWorkingEntry(repoRoot, relPosix, collector, terms);
  }
}

function scanWorkingEntry(repoRoot, relPosix, collector, terms) {
  const fullPath = path.join(repoRoot, ...relPosix.split('/'));
  let stats;
  try {
    stats = fs.lstatSync(fullPath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return;
    }
    throw new ScanError(`Cannot stat "${relPosix}": ${err.message}`);
  }
  if (stats.isSymbolicLink()) {
    const target = fs.readlinkSync(fullPath);
    scanTextLine(target, `${relPosix} (symlink)`, collector, terms);
    return;
  }
  if (!stats.isFile()) {
    return;
  }
  const content = fs.readFileSync(fullPath);
  scanBlobBuffer(content, relPosix, collector, terms);
}

function splitHeaderAndBody(contentText) {
  const separator = contentText.indexOf('\n\n');
  if (separator === -1) {
    return { headerLines: contentText.split('\n'), bodyLines: [] };
  }
  return {
    headerLines: contentText.slice(0, separator).split('\n'),
    bodyLines: contentText.slice(separator + 2).split('\n'),
  };
}

function scanCommitObject(oid, content, collector, terms) {
  const { headerLines, bodyLines } = splitHeaderAndBody(content.toString('utf8'));
  let inSignature = false;
  for (const line of headerLines) {
    if (inSignature && line.startsWith(' ')) {
      continue;
    }
    inSignature = line.startsWith('gpgsig');
    if (line.startsWith('author ')) {
      scanTextLine(line.slice(7), `${oid} (author)`, collector, terms);
    } else if (line.startsWith('committer ')) {
      scanTextLine(line.slice(10), `${oid} (committer)`, collector, terms);
    }
  }
  for (let index = 0; index < bodyLines.length; index += 1) {
    scanMessageLine(bodyLines[index], `${oid} (message):${index + 1}`, collector, terms);
  }
}

function scanTagObject(oid, content, collector, terms) {
  const { headerLines, bodyLines } = splitHeaderAndBody(content.toString('utf8'));
  for (const line of headerLines) {
    if (line.startsWith('tag ')) {
      scanTextLine(line.slice(4), `${oid} (tag-name)`, collector, terms);
    } else if (line.startsWith('tagger ')) {
      scanTextLine(line.slice(7), `${oid} (tagger)`, collector, terms);
    }
  }
  for (let index = 0; index < bodyLines.length; index += 1) {
    scanMessageLine(bodyLines[index], `${oid} (tag-message):${index + 1}`, collector, terms);
  }
}

function scanTreeObject(oid, content, collector, terms) {
  const oidByteLength = oid.length / 2;
  let offset = 0;
  while (offset < content.length) {
    const spaceIdx = content.indexOf(0x20, offset);
    const nulIdx = content.indexOf(0x00, offset);
    if (spaceIdx === -1 || nulIdx === -1 || spaceIdx > nulIdx) {
      throw new ScanError(`Malformed git tree object ${oid}.`);
    }
    const entryName = content.subarray(spaceIdx + 1, nulIdx).toString('utf8');
    scanPath(entryName, `tree:${oid.slice(0, 8)}:${entryName}`, collector, terms);
    // Advance strictly past the raw binary OID because OID bytes can contain 0x00 or 0x20.
    offset = nulIdx + 1 + oidByteLength;
  }
}

function createBatchParser(onObject) {
  const state = {
    mode: 'header',
    headerChunks: [],
    bodyChunks: [],
    bodyRemaining: 0,
    oid: '',
    type: '',
    received: 0,
  };
  return {
    push(chunk) {
      let cursor = 0;
      while (cursor < chunk.length) {
        if (state.mode === 'header') {
          cursor = consumeHeader(state, chunk, cursor, onObject);
        } else if (state.mode === 'body') {
          cursor = consumeBody(state, chunk, cursor, onObject);
        } else {
          cursor = consumeTrailingNewline(state, chunk, cursor);
        }
      }
    },
    finish(expectedCount) {
      if (state.mode !== 'header' || state.headerChunks.length > 0 || state.received !== expectedCount) {
        throw new ScanError(`Incomplete git cat-file stream (expected ${expectedCount} objects, received ${state.received}).`);
      }
    },
  };
}

function consumeHeader(state, chunk, cursor, onObject) {
  const newlineIdx = chunk.indexOf(0x0a, cursor);
  if (newlineIdx === -1) {
    state.headerChunks.push(chunk.subarray(cursor));
    return chunk.length;
  }
  state.headerChunks.push(chunk.subarray(cursor, newlineIdx));
  const line = Buffer.concat(state.headerChunks).toString('utf8');
  state.headerChunks = [];
  const parts = line.split(' ');
  if (parts.length === 2 && parts[1] === 'missing') {
    throw new ScanError(`Repository is missing git object ${parts[0]}.`);
  }
  const size = Number(parts[2]);
  if (parts.length !== 3 || !Number.isInteger(size) || size < 0) {
    throw new ScanError(`Unexpected git cat-file header: "${line}".`);
  }
  state.oid = parts[0];
  state.type = parts[1];
  state.bodyRemaining = size;
  state.bodyChunks = [];
  if (size === 0) {
    onObject({ oid: state.oid, type: state.type, content: Buffer.alloc(0) });
    state.mode = 'newline';
  } else {
    state.mode = 'body';
  }
  return newlineIdx + 1;
}

function consumeBody(state, chunk, cursor, onObject) {
  const available = chunk.length - cursor;
  const take = Math.min(available, state.bodyRemaining);
  state.bodyChunks.push(chunk.subarray(cursor, cursor + take));
  state.bodyRemaining -= take;
  if (state.bodyRemaining === 0) {
    onObject({ oid: state.oid, type: state.type, content: Buffer.concat(state.bodyChunks) });
    state.bodyChunks = [];
    state.mode = 'newline';
  }
  return cursor + take;
}

function consumeTrailingNewline(state, chunk, cursor) {
  if (chunk[cursor] !== 0x0a) {
    throw new ScanError(`Corrupt git cat-file framing after object ${state.oid}.`);
  }
  state.received += 1;
  state.mode = 'header';
  return cursor + 1;
}

async function resolveHistoryRevs(repoRoot, range) {
  if (range !== null) {
    return [range];
  }
  const head = await runGitCapture(repoRoot, ['rev-parse', '--verify', '-q', 'HEAD']);
  if (head.code === 0) {
    return ['--all', 'HEAD'];
  }
  if (head.code === 1) {
    return ['--all'];
  }
  throw new ScanError(`git rev-parse HEAD failed: ${head.stderr || `exit code ${head.code}`}`);
}

async function scanRefNames(repoRoot, collector, terms) {
  const outcome = await runGitCapture(repoRoot, ['for-each-ref', '--format=%(refname)']);
  if (outcome.code !== 0) {
    throw new ScanError(`git for-each-ref failed: ${outcome.stderr || `exit code ${outcome.code}`}`);
  }
  for (const refName of outcome.stdout.split(/\r?\n/)) {
    if (refName !== '') {
      scanTextLine(refName, `ref:${refName}`, collector, terms);
    }
  }
}

function waitForClose(child, label, stderrState) {
  return new Promise((resolve, reject) => {
    let settled = false;
    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(new ScanError(`Failed to run ${label}: ${err.message}`));
      }
    });
    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      const stderrText = Buffer.concat(stderrState.chunks).toString('utf8').trim();
      resolve({ code: code ?? 1, stderrText });
    });
  });
}

function scanHistoryObject(record, blobPaths, collector, terms) {
  if (record.type === 'blob') {
    const knownPath = blobPaths.get(record.oid) ?? record.oid.slice(0, 8);
    scanBlobBuffer(record.content, `history:${record.oid.slice(0, 8)}:${knownPath}`, collector, terms);
  } else if (record.type === 'commit') {
    scanCommitObject(record.oid, record.content, collector, terms);
  } else if (record.type === 'tag') {
    scanTagObject(record.oid, record.content, collector, terms);
  } else if (record.type === 'tree') {
    scanTreeObject(record.oid, record.content, collector, terms);
  }
}

function spawnHistoryPlumbing(repoRoot, revs) {
  const env = createGitEnv();
  const revList = spawn('git', ['-C', repoRoot, '-c', 'core.quotepath=false', 'rev-list', '--objects', ...revs], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const catFile = spawn('git', ['-C', repoRoot, 'cat-file', '--batch'], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const revErr = { chunks: [], bytes: 0 };
  const catErr = { chunks: [], bytes: 0 };
  revList.stderr.on('data', (chunk) => appendCapped(revErr, chunk));
  catFile.stderr.on('data', (chunk) => appendCapped(catErr, chunk));
  catFile.stdin.on('error', () => {
    // Broken pipe is reported via rev-list / cat-file close status.
  });
  return {
    revList,
    catFile,
    revClosed: waitForClose(revList, 'git rev-list', revErr),
    catClosed: waitForClose(catFile, 'git cat-file', catErr),
  };
}

function waitForWriteDrain(stream) {
  if (stream.destroyed || stream.writableEnded) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = () => {
      stream.off('drain', done);
      stream.off('error', done);
      stream.off('close', done);
      resolve();
    };
    stream.once('drain', done);
    stream.once('error', done);
    stream.once('close', done);
  });
}

async function forwardRevListLines(plumbing, state) {
  let remainder = Buffer.alloc(0);
  const forwardLine = async (lineBytes) => {
    if (lineBytes.length === 0 || state.error !== null) {
      return;
    }
    const line = lineBytes.toString('utf8');
    const spaceIdx = line.indexOf(' ');
    const oid = spaceIdx === -1 ? line : line.slice(0, spaceIdx);
    const objectPath = spaceIdx === -1 ? '' : line.slice(spaceIdx + 1);
    if (objectPath !== '') {
      state.blobPaths.set(oid, objectPath);
      scanPath(objectPath, `history:${oid.slice(0, 8)}:${objectPath}`, state.collector, state.terms);
    }
    state.sentCount += 1;
    if (!plumbing.catFile.stdin.write(`${oid}\n`)) {
      await waitForWriteDrain(plumbing.catFile.stdin);
    }
  };
  for await (const chunk of plumbing.revList.stdout) {
    const combined = remainder.length === 0 ? chunk : Buffer.concat([remainder, chunk]);
    let start = 0;
    while (true) {
      const nl = combined.indexOf(0x0a, start);
      if (nl === -1) {
        break;
      }
      await forwardLine(combined.subarray(start, nl));
      start = nl + 1;
    }
    remainder = combined.subarray(start);
    if (state.error !== null) {
      break;
    }
  }
  await forwardLine(remainder);
  plumbing.catFile.stdin.end();
}

async function streamHistoryObjects(repoRoot, revs, collector, terms) {
  const plumbing = spawnHistoryPlumbing(repoRoot, revs);
  const state = { blobPaths: new Map(), collector, terms, error: null, sentCount: 0 };
  const parser = createBatchParser((record) => {
    if (state.error === null) {
      try {
        scanHistoryObject(record, state.blobPaths, collector, terms);
      } catch (err) {
        state.error = err;
        plumbing.revList.kill();
        plumbing.catFile.kill();
      }
    }
  });
  const catReaderDone = new Promise((resolve) => {
    plumbing.catFile.stdout.on('data', (chunk) => {
      if (state.error !== null) {
        return;
      }
      try {
        parser.push(chunk);
      } catch (err) {
        state.error = err;
        plumbing.revList.kill();
        plumbing.catFile.kill();
      }
    });
    plumbing.catFile.stdout.once('end', resolve);
    plumbing.catFile.stdout.once('close', resolve);
  });
  await forwardRevListLines(plumbing, state);
  await catReaderDone;
  const [revOutcome, catOutcome] = await Promise.all([plumbing.revClosed, plumbing.catClosed]);
  if (state.error !== null) {
    throw state.error;
  }
  if (revOutcome.code !== 0) {
    throw new ScanError(`git rev-list failed: ${revOutcome.stderrText || `exit code ${revOutcome.code}`}`);
  }
  if (catOutcome.code !== 0) {
    throw new ScanError(`git cat-file failed: ${catOutcome.stderrText || `exit code ${catOutcome.code}`}`);
  }
  parser.finish(state.sentCount);
}

async function scanHistory(repoRoot, range, collector, terms) {
  if (range === null) {
    await scanRefNames(repoRoot, collector, terms);
  }
  const revs = await resolveHistoryRevs(repoRoot, range);
  await streamHistoryObjects(repoRoot, revs, collector, terms);
}

function reportFindings(findings) {
  if (findings.length === 0) {
    process.stdout.write('privacy-scan: clean\n');
    return 0;
  }
  for (const finding of findings) {
    process.stdout.write(`[${finding.rule}] ${finding.location}: ${finding.excerpt}\n`);
  }
  process.stdout.write(`privacy-scan: ${findings.length} finding(s).\n`);
  return 1;
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  const repoRoot = await resolveRepoRoot(options.rootDir);
  if (options.wordsPath !== null) {
    await ensureWordsFileSafe(repoRoot, options.wordsPath);
  }
  const terms = loadWordList(options.wordsPath);
  const collector = createFindingCollector(terms);
  await scanWorkingTree(repoRoot, collector, terms);
  if (!options.noHistory) {
    await scanHistory(repoRoot, options.range, collector, terms);
  }
  process.exitCode = reportFindings(collector.findings);
}

main().catch((err) => {
  const message = err instanceof ScanError ? err.message : `Unexpected error: ${err.message}`;
  process.stderr.write(`privacy-scan: ${message}\n`);
  process.exitCode = 2;
});
