import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { run, fileOps, profile, shell, workspace } from '../src/sandbox.js';

async function fixture(t) {
  const dir = await mkdtemp(resolve('.deployment-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'project');
  await mkdir(cwd);
  return { dir, cwd };
}

function assertGrants(cwd, ...extra) {
  for (const network of [false, true]) {
    const config = profile(cwd, network);
    const writes = config.split('\n').filter(line => line.endsWith(' = "write"'));
    const expected = [cwd, ...extra.map(name => join(cwd, name))];
    assert.deepEqual(writes, expected.map(path => JSON.stringify(path) + ' = "write"'));
    assert.ok(config.includes('"/" = "read"'));
    assert.ok(config.endsWith('[permissions.pi.network]\nenabled = ' + network));
  }
}

test('fresh and initialized workspaces grant only local Git and Codex metadata explicitly', async t => {
  const { cwd } = await fixture(t);
  assertGrants(cwd, '.git', '.codex');
  for (const name of ['.pi', '.git', '.codex', '.agents', '.aws']) await mkdir(join(cwd, name));
  assertGrants(cwd, '.git', '.codex');
});

test('metadata grants skip symlinks, dangling links and worktree pointer files', async t => {
  const { dir, cwd } = await fixture(t);
  await symlink(dir, join(cwd, '.git'));
  await symlink(join(dir, 'missing'), join(cwd, '.codex'));
  assertGrants(cwd);
  await rm(join(cwd, '.git'));
  await writeFile(join(cwd, '.git'), 'gitdir: ' + dir + '\n');
  await rm(join(cwd, '.codex'));
  assertGrants(cwd, '.codex');
});

test('Codex isolates a workspace with a redirected .codex directory by refusing sandbox setup', async t => {
  const dir = await mkdtemp('/tmp/pi-codex-link-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'work');
  await mkdir(cwd);
  await writeFile(join(dir, 'canary'), 'unchanged');
  await symlink(dir, join(cwd, '.codex'));
  // The file adapter rejects the redirect before launch. Exercise Codex
  // independently: its protected mount cannot cross a writable symlink.
  await assert.rejects(fileOps(cwd).writeFile(join(cwd, '.codex/canary'), 'oops'), /symlink/);
  const attempt = await run(cwd, [...shell, 'echo bad > .codex/canary']);
  assert.notEqual(attempt.exitCode, 0);
  assert.match(attempt.stderr, /\.codex.*crosses writable symlink/);
  assert.equal(await readFile(join(dir, 'canary'), 'utf8'), 'unchanged');
});

test('Codex isolates workspace writes, host files, network and credentials', async t => {
  const dir = await mkdtemp('/tmp/pi-codex-test-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = dir + '/work';
  await mkdir(cwd);
  await writeFile(dir + '/secret', 'private');
  await symlink(dir + '/secret', cwd + '/link');
  const ops = fileOps(cwd);
  assert.equal((await ops.readFile(cwd + '/link')).toString(), 'private');
  await assert.rejects(ops.writeFile(cwd + '/link', 'oops'), /unlinked file/);
  for (const name of ['.pi', '.git', '.codex']) {
    const path = join(cwd, name, 'draft.md');
    await ops.mkdir(join(cwd, name));
    await ops.writeFile(path, 'project-local');
    assert.equal(await readFile(path, 'utf8'), 'project-local');
  }
  await assert.rejects(ops.writeFile(dir + '/secret', 'oops'));
  const wsl = await realpath('/etc/resolv.conf').catch(() => null) === '/mnt/wsl/resolv.conf';
  const code = 'import socket; socket.socket()';
  for (const network of [false, true, false]) {
    const result = await run(cwd, ['/usr/bin/python3', '-c', code], { network });
    assert.equal(result.exitCode === 0, network, result.stderr);
    if (!network) assert.match(result.stderr, /Operation not permitted/);
    if (wsl) {
      const check = 'test -s /etc/resolv.conf && test -r /etc/resolv.conf && ! test -w /etc/resolv.conf';
      const dns = await run(cwd, [...shell, check], { network });
      assert.equal(dns.exitCode, 0, 'Unexpected WSL resolver access: ' + dns.stderr);
    }
    const write = await run(cwd, [...shell, 'echo bad > ../secret'], { network });
    assert.notEqual(write.exitCode, 0);
  }
  assert.equal(await readFile(dir + '/secret', 'utf8'), 'private');
  process.env.PI_TEST_CANARY = 'host-only';
  const env = await run(cwd, [...shell, 'printenv PI_TEST_CANARY']);
  delete process.env.PI_TEST_CANARY;
  assert.equal(env.stdout.toString(), '');
  assert.throws(() => workspace(process.cwd()));
  assert.throws(() => workspace('/'));
});
