import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { commitAll, git, initRepo, runScanner, writeRepoFile } from './helpers/git-fixture.mjs';

const makeUuid = () => ['12345678', '9abc', '4def', '8123', '456789abcdef'].join('-');

const TOKEN_CASES = [
  ['token-github', 'gh' + 'p_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'],
  ['token-github', 'github_' + 'pat_' + '11ABCDEFG0_a1b2c3d4e5f6g7h8i9j0k1l2m3'],
  ['token-anthropic', 'sk-' + 'ant-' + 'api03-a1b2c3d4e5f6g7h8i9j0-XYZ'],
  ['token-openai', 'sk-' + 'proj-' + 'a1b2c3d4e5f6g7h8i9j0-ABC123'],
  ['token-openai', 'sk-' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0'],
  ['token-google', 'AI' + 'za' + 'SyA1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q'],
  ['token-google', 'ya' + '29.' + 'a0AfH6SMBx1234567890abcdefghij'],
  ['token-aws', 'AK' + 'IA' + 'IOSFODNN7EXAMPLE'],
  ['token-slack', 'xox' + 'b-' + '123456789012-123456789012-abcdefgh'],
  ['token-slack', 'xapp' + '-' + '1-A0123456789-987654321098-deadbeef'],
  ['token-jwt', ['ey' + 'JhbGciOiJIUzI1NiJ9', 'ey' + 'JzdWIiOiIxMjM0NTY3ODkwIn0', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.')],
  ['private-key', '-----' + 'BEGIN RSA PRIVATE KEY' + '-----'],
  ['private-key', '-----' + 'BEGIN OPENSSH PRIVATE KEY' + '-----'],
];

const FLAGGED_PATHS = [
  ['C:', 'Users', 'sampledev', 'project'].join('\\'),
  ['c:', 'Users', 'sampledev', 'notes.txt'].join('/'),
  `"${['C:', 'Users', 'sampledev', 'app'].join('\\\\')}"`,
  ['', 'Users', 'sampledev', 'repo'].join('/'),
  ['', 'home', 'sampledev', 'repo'].join('/'),
  'file://' + ['', 'home', 'sampledev', 'report.html'].join('/'),
  'cwd=' + ['', 'Users', 'sampledev'].join('/'),
];

const ALLOWED_PATHS = [
  'C:\\Users\\<you>\\app',
  'C:\\Users\\you\\app',
  'C:\\Users\\user\\app',
  'C:\\Users\\username\\app',
  'C:\\Users\\name\\app',
  'C:\\Users\\runner\\work',
  'C:\\Users\\Public\\docs',
  'C:\\Users\\Default\\cfg',
  'C:\\Users\\%USERNAME%\\app',
  '%USERPROFILE%\\app',
  '/Users/<you>/app',
  '/Users/Shared/data',
  '/home/you/app',
  '/home/user/app',
  '/home/name/app',
  '/home/runner/work',
  '/home/$HOME/app',
  '/home/${USER}/app',
  '$HOME/app',
  'https://example.invalid/home/sampledev',
  '/srv/home/sampledev',
  '/users/profile',
];

test('empty and clean repository with placeholders and contributor emails exits 0', (t) => {
  const fixture = initRepo(t);
  const emptyScan = runScanner(fixture);
  assert.equal(emptyScan.status, 0, emptyScan.combined);
  assert.match(emptyScan.stdout, /clean/);

  writeRepoFile(fixture, 'docs.txt', [
    ...ALLOWED_PATHS,
    `id=${makeUuid()} // privacy-scan: allow`,
    'contact=outside-dev@example.invalid',
  ].join('\n') + '\n');
  commitAll(fixture, [
    'feat(workers): add claude and codex driver specs',
    '',
    'Co-Authored-By: Demo Peer <peer@example.invalid>',
  ].join('\n'));

  const cleanScan = runScanner(fixture);
  assert.equal(cleanScan.status, 0, cleanScan.combined);
});

test('built-in token and private-key rules detect and mask every sample', (t) => {
  for (const [expectedRule, secret] of TOKEN_CASES) {
    const fixture = initRepo(t);
    writeRepoFile(fixture, 'config.txt', `value=${secret}\n`);
    const scan = runScanner(fixture);
    assert.equal(scan.status, 1, `expected finding for ${expectedRule}: ${scan.combined}`);
    assert.match(scan.stdout, new RegExp(`\\[${expectedRule}\\]`));
    assert.equal(scan.combined.includes(secret), false, `unmasked secret leaked for ${expectedRule}`);
  }
});

test('home path rule flags real-looking users across platforms and masks username', (t) => {
  const fixture = initRepo(t);
  writeRepoFile(fixture, 'paths.txt', FLAGGED_PATHS.join('\n') + '\n');
  const scan = runScanner(fixture);
  assert.equal(scan.status, 1, scan.combined);
  const lines = scan.stdout.split('\n').filter((line) => line.startsWith('[user-home-path]'));
  assert.equal(lines.length, FLAGGED_PATHS.length, scan.stdout);
  assert.equal(scan.combined.includes('sampledev'), false, `username leaked: ${scan.combined}`);
});

test('inline uuid allow marker only suppresses uuids and not other rules', (t) => {
  const fixture = initRepo(t);
  const uuid = makeUuid();
  const token = 'gh' + 'p_' + 'z9Y8x7W6v5U4t3S2r1Q0p9O8n7M6l5K4j3I2';
  writeRepoFile(fixture, 'ids.txt', [
    `bare=${uuid}`,
    `allowed=${uuid} // privacy-scan: allow`,
    `stillBadToken=${token} // privacy-scan: allow`,
    `stillBadPath=${['', 'home', 'sampledev', 'dir'].join('/')} // privacy-scan: allow`,
  ].join('\n') + '\n');

  const scan = runScanner(fixture);
  assert.equal(scan.status, 1, scan.combined);
  assert.equal(scan.combined.includes(uuid), false);
  assert.equal(scan.combined.includes(token), false);
  assert.equal(scan.combined.includes('sampledev'), false);
  assert.equal(scan.stdout.split('\n').filter((line) => line.startsWith('[uuid]')).length, 1);
  assert.match(scan.stdout, /\[token-github\]/);
  assert.match(scan.stdout, /\[user-home-path\]/);
});

test('forbidden file names are caught in working tree and tree history even for empty blobs', (t) => {
  const fixture = initRepo(t);
  writeRepoFile(fixture, 'empty.txt', '');
  writeRepoFile(fixture, 'nested/AUTH.JSON', '');
  writeRepoFile(fixture, 'certs/demo.KEY', '');
  writeRepoFile(fixture, 'app/.env.local', '');
  commitAll(fixture, 'chore: seed files');

  fs.unlinkSync(path.join(fixture.repoDir, 'nested/AUTH.JSON'));
  fs.unlinkSync(path.join(fixture.repoDir, 'certs/demo.KEY'));
  fs.unlinkSync(path.join(fixture.repoDir, 'app/.env.local'));
  commitAll(fixture, 'chore: remove forbidden files');

  const scan = runScanner(fixture);
  assert.equal(scan.status, 1, scan.combined);
  assert.match(scan.stdout, /\[forbidden-file\].*AUTH\.JSON/);
  assert.match(scan.stdout, /\[forbidden-file\].*demo\.KEY/);
  assert.match(scan.stdout, /\[forbidden-file\].*\.env\.local/);
});

test('arabic term, NFC/NFD normalization, BOM, comments, and repeated words stay masked', (t) => {
  const fixture = initRepo(t);
  const arabicTerm = 'مشروع-سري';
  const nfcTerm = 'caf\u00e9-acme';
  const nfdTerm = 'cafe\u0301-acme';
  const wordsFile = path.join(fixture.baseDir, 'words.txt');
  fs.writeFileSync(wordsFile, `\uFEFF# private comment\r\n  ${arabicTerm}  \r\n${nfcTerm}\r\n  xy  \r\n`, 'utf8');

  writeRepoFile(fixture, `docs/${arabicTerm}.txt`, `${arabicTerm} and ${arabicTerm} plus ${nfdTerm} and XY\n`);
  commitAll(fixture, `feat: update ${arabicTerm}`);

  const scan = runScanner(fixture, ['--words', wordsFile]);
  assert.equal(scan.status, 1, scan.combined);
  assert.match(scan.stdout, /\[private-word\]/);
  assert.equal(scan.combined.includes(arabicTerm), false, `arabic term leaked: ${scan.combined}`);
  assert.equal(scan.combined.toLowerCase().includes(nfcTerm), false, `nfc term leaked: ${scan.combined}`);
  assert.equal(scan.combined.toLowerCase().includes(nfdTerm), false, `nfd term leaked: ${scan.combined}`);
  assert.equal(/\bxy\b/i.test(scan.combined), false, `short term leaked: ${scan.combined}`);
});

test('binary blob containing raw ascii or arabic private words is caught after deletion', (t) => {
  const fixture = initRepo(t);
  const asciiTerm = 'acme-vault-key';
  const arabicTerm = 'كلمة-خاصة';
  const wordsFile = path.join(fixture.baseDir, 'words.txt');
  fs.writeFileSync(wordsFile, `${asciiTerm}\n${arabicTerm}\n`, 'utf8');

  const binaryPayload = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01, 0xff]),
    Buffer.from(asciiTerm.toUpperCase(), 'utf8'),
    Buffer.from([0x00, 0xfe, 0x00]),
    Buffer.from(arabicTerm, 'utf8'),
  ]);
  writeRepoFile(fixture, 'assets/blob.bin', binaryPayload);
  commitAll(fixture, 'chore: add binary');

  const workingScan = runScanner(fixture, ['--words', wordsFile]);
  assert.equal(workingScan.status, 1, workingScan.combined);
  assert.match(workingScan.stdout, /\[private-word\].*\(binary\)/);
  assert.equal(workingScan.combined.toLowerCase().includes(asciiTerm), false);
  assert.equal(workingScan.combined.includes(arabicTerm), false);

  fs.unlinkSync(path.join(fixture.repoDir, 'assets/blob.bin'));
  commitAll(fixture, 'chore: remove binary');

  const historyScan = runScanner(fixture, ['--words', wordsFile]);
  assert.equal(historyScan.status, 1, historyScan.combined);
  assert.match(historyScan.stdout, /\[private-word\].*history:.*\(binary\)/);
  assert.equal(historyScan.combined.toLowerCase().includes(asciiTerm), false);
  assert.equal(historyScan.combined.includes(arabicTerm), false);
});

test('ai attribution trailers in commit and tag messages are detected and masked', (t) => {
  const fixture = initRepo(t);
  writeRepoFile(fixture, 'README.md', '# demo-app\n');
  const coAuthorTrailer = ['Co-Authored-By', 'Claude <noreply@anthropic.com>'].join(': ');
  const footerLine = ['Generated', 'with', '[Claude Code](https://example.invalid)'].join(' ');
  commitAll(fixture, `feat: init\n\n${coAuthorTrailer}`);
  git(fixture, ['tag', '-a', 'v1.0.0', '-m', `release\n\n${footerLine}\nAI-Assisted: yes`]);

  const scan = runScanner(fixture);
  assert.equal(scan.status, 1, scan.combined);
  const aiLines = scan.stdout.split('\n').filter((line) => line.startsWith('[ai-attribution]'));
  assert.equal(aiLines.length, 3, scan.stdout);
  assert.equal(scan.combined.includes('noreply@anthropic.com'), false);
  assert.equal(scan.combined.includes('Claude Code'), false);
});
