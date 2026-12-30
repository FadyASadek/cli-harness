import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SCANNER_PATH = path.resolve(__dirname, '..', '..', '..', 'scripts', 'privacy-scan.mjs');

const DEFAULT_AUTHOR = { name: 'Demo Author', email: 'contributor@example.invalid' };

export function createTempEnv(t) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-harness-pscan-'));
  const homeDir = path.join(baseDir, 'home');
  const repoDir = path.join(baseDir, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  t.after(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
  });
  const env = {
    ...process.env,
    CLI_HARNESS_TEST: '1',
    CLI_HARNESS_TEST_ROOT: baseDir,
    CLI_HARNESS_USER_HOME: homeDir,
    CLI_HARNESS_HOME: path.join(homeDir, '.cli-harness'),
    HOME: homeDir,
    USERPROFILE: homeDir,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  return { baseDir, homeDir, repoDir, env };
}

export function git(fixture, args, identity = DEFAULT_AUTHOR) {
  const authorEnv = {
    ...fixture.env,
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.committerName ?? identity.name,
    GIT_COMMITTER_EMAIL: identity.committerEmail ?? identity.email,
  };
  return execFileSync(
    'git',
    [
      '-C',
      fixture.repoDir,
      '-c',
      `user.name=${identity.name}`,
      '-c',
      `user.email=${identity.email}`,
      '-c',
      'core.autocrlf=false',
      '-c',
      'core.quotepath=false',
      ...args,
    ],
    { env: authorEnv, encoding: 'utf8' },
  );
}

export function initRepo(t) {
  const fixture = createTempEnv(t);
  git(fixture, ['init', '-b', 'main']);
  return fixture;
}

export function writeRepoFile(fixture, relPath, content) {
  const fullPath = path.join(fixture.repoDir, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
  return fullPath;
}

export function commitAll(fixture, message, identity) {
  git(fixture, ['add', '--', '.'], identity);
  git(fixture, ['commit', '--allow-empty', '-m', message], identity);
  return git(fixture, ['rev-parse', 'HEAD']).trim();
}

export function runScanner(fixture, extraArgs = []) {
  const outcome = spawnSync(process.execPath, [SCANNER_PATH, '--root', fixture.repoDir, ...extraArgs], {
    env: fixture.env,
    encoding: 'utf8',
  });
  return {
    status: outcome.status,
    stdout: outcome.stdout ?? '',
    stderr: outcome.stderr ?? '',
    combined: `${outcome.stdout ?? ''}\n${outcome.stderr ?? ''}`,
  };
}
