import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import test from 'node:test';
import { run, fileOps, shell, workspace } from '../src/sandbox.js';

test('Codex isolates workspace writes, host files, network and credentials', async t => {
  const dir = await mkdtemp('/tmp/pi-codex-test-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = dir + '/work';
  await mkdir(cwd);
  await mkdir(cwd + '/.pi');
  await writeFile(dir + '/secret', 'private');
  await symlink(dir + '/secret', cwd + '/link');
  const ops = fileOps(cwd);
  await assert.rejects(ops.readFile(cwd + '/link'));
  await assert.rejects(ops.writeFile(cwd + '/link', 'oops'));
  await assert.rejects(ops.writeFile(cwd + '/.pi/policy', 'oops'));
  await assert.rejects(ops.writeFile(dir + '/secret', 'oops'));
  const wsl = await realpath('/etc/resolv.conf').catch(() => null) === '/mnt/wsl/resolv.conf';
  const code = 'import socket; socket.socket()';
  for (const network of [false, true, false]) {
    const result = await run(cwd, ['/usr/bin/python3', '-c', code], { network });
    assert.equal(result.exitCode === 0, network, result.stderr);
    if (!network) assert.match(result.stderr, /Operation not permitted/);
    if (wsl) {
      const check = network
        ? 'test -s /etc/resolv.conf && test -r /etc/resolv.conf && ! test -w /etc/resolv.conf'
        : '! test -r /mnt/wsl/resolv.conf';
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
