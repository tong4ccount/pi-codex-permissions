// Run outside Pi. Mutating Git commands use disposable repositories only.
// No host Git settings, hooks, credentials, remotes or existing project data.
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run } from '../src/sandbox.js';

// Accept the old experiment flag, but always exercise the real adapter.
if (process.argv.length > 3 || (process.argv.length === 3 && process.argv[2] !== '--explicit')) {
  throw new Error('Usage: node scripts/check-git.mjs');
}

const root = await mkdtemp('/tmp/pi-git-check-');
const fresh = join(root, 'empty');
const repo = join(root, 'repository');
const project = join(root, 'metadata');
const git = ['/usr/bin/git', '-c', 'user.name=Pi fixture', '-c', 'user.email=fixture@example.invalid',
  '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false'];

async function check(cwd, name, argv) {
  const result = await run(cwd, argv, { timeout: 15 });
  if (result.exitCode !== 0) process.exitCode = 1;
  const diagnostic = result.exitCode === 0 ? 'OK' :
    'failed: ' + (result.stderr.trim() || 'exit ' + result.exitCode);
  console.log(name + ': ' + diagnostic);
  return result.exitCode === 0;
}

const probe = (cwd, name, ...args) => check(cwd, name, [...git, ...args]);

try {
  console.log('Profile: current adapter');
  await mkdir(fresh);
  await mkdir(repo);
  // Isolate metadata probes from Git initialization and the seeded fixture.
  await mkdir(project);
  if (!await check(project, 'Workspace write', ['/usr/bin/touch', 'baseline'])) {
    throw new Error('Workspace write failed. Metadata checks would be inconclusive.');
  }
  for (const dir of ['.pi', '.codex', '.git']) {
    await mkdir(join(project, dir));
    await check(project, dir + ' write', ['/usr/bin/touch', dir + '/probe']);
  }

  // Test an existing repository independently of the fresh git init case.
  const seed = (...args) => execFileSync(git[0], [...git.slice(1), ...args], {
    cwd: repo, env: { HOME: root, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' },
  });
  seed('init', '--quiet', '--initial-branch=main', '--template=');
  seed('commit', '--quiet', '--allow-empty', '-m', 'Disposable fixture');
  await writeFile(join(repo, 'sample.txt'), 'sample\n');

  if (!await probe(repo, 'Read status', '--no-optional-locks', 'status', '--short')) {
    throw new Error('Baseline Git read failed. Write checks would be inconclusive.');
  }
  if (await probe(fresh, 'Initialize', 'init', '--template=')) {
    const head = await readFile(join(fresh, '.git', 'HEAD'), 'utf8').catch(() => '');
    const persisted = head.startsWith('ref: refs/heads/');
    if (!persisted) process.exitCode = 1;
    console.log('Initialized HEAD persisted: ' + (persisted ? 'OK' : 'failed'));
  }
  await probe(repo, 'Stage', 'add', '--', 'sample.txt');
  await probe(repo, 'Commit', 'commit', '-m', 'Sandbox check');
  await probe(repo, 'Create branch', 'branch', 'sandbox-check');
  await probe(repo, 'Create worktree', 'worktree', 'add', '--detach', './checkout', 'HEAD');
} finally {
  await rm(root, { recursive: true, force: true });
}
