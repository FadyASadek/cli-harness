import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { commitAll, git, initRepo, runScanner, writeRepoFile } from './helpers/git-fixture.mjs';

test('secret deleted in a later commit is still caught unless excluded by range or no-history', (t) => {
  const fixture = initRepo(t);
  const secret = 'sk-' + 'ant-' + 'api03-secret0123456789abcdef';
  writeRepoFile(fixture, 'app.txt', `key=${secret}\n`);
  const firstCommit = commitAll(fixture, 'feat: add config');

  writeRepoFile(fixture, 'app.txt', 'clean=true\n');
  const secondCommit = commitAll(fixture, 'fix: remove key');

  const fullScan = runScanner(fixture);
  assert.equal(fullScan.status, 1, fullScan.combined);
  assert.match(fullScan.stdout, /\[token-anthropic\]/);
  assert.equal(fullScan.combined.includes(secret), false);

  const noHistoryScan = runScanner(fixture, ['--no-history']);
  assert.equal(noHistoryScan.status, 0, noHistoryScan.combined);

  const laterRangeScan = runScanner(fixture, ['--range', `${firstCommit}..${secondCommit}`]);
  assert.equal(laterRangeScan.status, 0, laterRangeScan.combined);

  const firstRangeScan = runScanner(fixture, ['--range', firstCommit]);
  assert.equal(firstRangeScan.status, 1, firstRangeScan.combined);
});

test('private term is detected in commit message, author, committer, tag, ref, and file name', (t) => {
  const cases = [
    {
      label: 'commit-message',
      term: 'acme-msg-token',
      setup(fixture, term) {
        writeRepoFile(fixture, 'a.txt', 'ok\n');
        commitAll(fixture, `chore: mention ${term}`);
      },
      pattern: /\(message\):/,
    },
    {
      label: 'author',
      term: 'owner-hidden@example.invalid',
      setup(fixture, term) {
        writeRepoFile(fixture, 'a.txt', 'ok\n');
        commitAll(fixture, 'chore: init', { name: 'Demo', email: term });
      },
      pattern: /\(author\)/,
    },
    {
      label: 'committer',
      term: 'committer-hidden-name',
      setup(fixture, term) {
        writeRepoFile(fixture, 'a.txt', 'ok\n');
        commitAll(fixture, 'chore: init', {
          name: 'Demo',
          email: 'dev@example.invalid',
          committerName: term,
          committerEmail: 'dev@example.invalid',
        });
      },
      pattern: /\(committer\)/,
    },
    {
      label: 'annotated-tag',
      term: 'acme-tag-note',
      setup(fixture, term) {
        writeRepoFile(fixture, 'a.txt', 'ok\n');
        commitAll(fixture, 'chore: init');
        git(fixture, ['tag', '-a', 'v1.0', '-m', `release ${term}`]);
      },
      pattern: /\(tag-message\):/,
    },
    {
      label: 'lightweight-tag',
      term: 'acme-light-tag',
      setup(fixture, term) {
        writeRepoFile(fixture, 'a.txt', 'ok\n');
        commitAll(fixture, 'chore: init');
        git(fixture, ['tag', term]);
      },
      pattern: /ref:refs\/tags\//,
    },
    {
      label: 'file-name',
      term: 'acme-secret-file',
      setup(fixture, term) {
        writeRepoFile(fixture, `dir/${term}.txt`, 'harmless\n');
        commitAll(fixture, 'chore: init');
        fs.unlinkSync(path.join(fixture.repoDir, `dir/${term}.txt`));
        commitAll(fixture, 'chore: delete');
      },
      pattern: /\[private-word\]/,
    },
  ];

  for (const scenario of cases) {
    const fixture = initRepo(t);
    scenario.setup(fixture, scenario.term);
    const wordsFile = path.join(fixture.baseDir, `${scenario.label}.words`);
    fs.writeFileSync(wordsFile, `${scenario.term}\n`, 'utf8');

    const scan = runScanner(fixture, ['--words', wordsFile]);
    assert.equal(scan.status, 1, `${scenario.label}: ${scan.combined}`);
    assert.match(scan.stdout, scenario.pattern, `${scenario.label}: ${scan.stdout}`);
    assert.equal(
      scan.combined.toLowerCase().includes(scenario.term.toLowerCase()),
      false,
      `${scenario.label} leaked private term: ${scan.combined}`,
    );
  }
});

test('working tree scans untracked files, skips ignored files, and tolerates deleted tracked files', (t) => {
  const fixture = initRepo(t);
  writeRepoFile(fixture, '.gitignore', 'ignored-dir/\n');
  writeRepoFile(fixture, 'tracked.txt', 'ok\n');
  commitAll(fixture, 'chore: init');

  writeRepoFile(fixture, 'ignored-dir/secret.txt', 'AK' + 'IA' + 'IOSFODNN7EXAMPLE\n');
  fs.unlinkSync(path.join(fixture.repoDir, 'tracked.txt'));
  assert.equal(runScanner(fixture).status, 0);

  writeRepoFile(fixture, 'untracked.txt', 'xox' + 'p-1234567890-1234567890-abcdefgh\n');
  const untrackedScan = runScanner(fixture);
  assert.equal(untrackedScan.status, 1, untrackedScan.combined);
  assert.match(untrackedScan.stdout, /\[token-slack\] untracked\.txt:1/);
});

test('word list safety rules refuse tracked, unignored, and dot-dot-prefixed files while allowing ignored files', (t) => {
  const fixture = initRepo(t);
  writeRepoFile(fixture, '.gitignore', 'privacy-words.local.txt\n');
  writeRepoFile(fixture, 'tracked-words.txt', 'acme-secret\n');
  commitAll(fixture, 'chore: init');

  const trackedScan = runScanner(fixture, ['--words', path.join(fixture.repoDir, 'tracked-words.txt')]);
  assert.equal(trackedScan.status, 2, trackedScan.combined);

  const unignoredPath = writeRepoFile(fixture, 'unignored-words.txt', 'acme-secret\n');
  assert.equal(runScanner(fixture, ['--words', unignoredPath]).status, 2);

  const dotDotNamePath = writeRepoFile(fixture, '..words.txt', 'acme-secret\n');
  assert.equal(runScanner(fixture, ['--words', dotDotNamePath]).status, 2);

  fs.unlinkSync(unignoredPath);
  fs.unlinkSync(dotDotNamePath);
  const ignoredWordsPath = writeRepoFile(fixture, 'privacy-words.local.txt', 'never-in-repo\n');
  const allowedScan = runScanner(fixture, ['--words', ignoredWordsPath]);
  assert.equal(allowedScan.status, 0, allowedScan.combined);
});

test('invalid cli arguments exit 2 without modifying repository state', (t) => {
  const fixture = initRepo(t);
  writeRepoFile(fixture, 'README.md', '# demo-app\n');
  commitAll(fixture, 'chore: init');
  const statusBefore = git(fixture, ['status', '--porcelain']);
  const headBefore = git(fixture, ['rev-parse', 'HEAD']);

  const badArgSets = [
    ['--unknown-flag'],
    ['--range', 'HEAD', '--no-history'],
    ['--range', '--all'],
    ['--words', ''],
    ['--words', path.join(fixture.baseDir, 'missing.txt')],
    ['--root', ''],
    ['--root', path.join(fixture.baseDir, 'does-not-exist')],
  ];
  for (const args of badArgSets) {
    const scan = runScanner(fixture, args);
    assert.equal(scan.status, 2, `args ${JSON.stringify(args)}: ${scan.combined}`);
  }

  assert.equal(git(fixture, ['status', '--porcelain']), statusBefore);
  assert.equal(git(fixture, ['rev-parse', 'HEAD']), headBefore);
});

test('non-git directory and corrupted repositories exit 2 and never report clean', (t) => {
  const nonGitFixture = initRepo(t);
  const plainDir = path.join(nonGitFixture.baseDir, 'plain');
  fs.mkdirSync(plainDir, { recursive: true });
  const nonGit = runScanner({ ...nonGitFixture, repoDir: plainDir });
  assert.equal(nonGit.status, 2, nonGit.combined);

  const badHead = initRepo(t);
  writeRepoFile(badHead, 'file.txt', 'hello\n');
  commitAll(badHead, 'chore: init');
  fs.writeFileSync(path.join(badHead.repoDir, '.git', 'HEAD'), 'not a valid ref\n');
  assert.equal(runScanner(badHead).status, 2);

  const badRange = initRepo(t);
  writeRepoFile(badRange, 'file.txt', 'hello\n');
  commitAll(badRange, 'chore: init');
  assert.equal(runScanner(badRange, ['--range', 'no-such-ref..HEAD']).status, 2);

  const badIndex = initRepo(t);
  writeRepoFile(badIndex, 'file.txt', 'hello\n');
  commitAll(badIndex, 'chore: init');
  fs.writeFileSync(path.join(badIndex.repoDir, '.git', 'index'), Buffer.from('corrupt-index'));
  assert.equal(runScanner(badIndex).status, 2);

  const missingObj = initRepo(t);
  writeRepoFile(missingObj, 'blob.txt', 'unique-content-for-missing-object\n');
  commitAll(missingObj, 'chore: init');
  const blobOid = git(missingObj, ['rev-parse', 'HEAD:blob.txt']).trim();
  const objPath = path.join(missingObj.repoDir, '.git', 'objects', blobOid.slice(0, 2), blobOid.slice(2));
  fs.chmodSync(objPath, 0o600);
  fs.unlinkSync(objPath);
  const missingScan = runScanner(missingObj);
  assert.equal(missingScan.status, 2, missingScan.combined);

  const corruptObj = initRepo(t);
  writeRepoFile(corruptObj, 'blob.txt', 'unique-content-for-corrupt-object\n');
  commitAll(corruptObj, 'chore: init');
  const corruptOid = git(corruptObj, ['rev-parse', 'HEAD:blob.txt']).trim();
  const corruptPath = path.join(corruptObj.repoDir, '.git', 'objects', corruptOid.slice(0, 2), corruptOid.slice(2));
  fs.chmodSync(corruptPath, 0o600);
  fs.writeFileSync(corruptPath, Buffer.from('not-zlib-data'));
  assert.equal(runScanner(corruptObj).status, 2);
});
