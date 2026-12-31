import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { checkPath, filesystem, mountRules, piInstallation, writePlan } from '../src/filesystem.js';
import { bashOps, fileOps, profile, run, shell } from '../src/sandbox.js';
import { installDefaultPolicy } from '../scripts/stage.mjs';
import { loadFallback } from '../src/review.js';

async function fixture(t, native = false) {
  const dir = await mkdtemp(native ? '/tmp/pi-files-' : resolve('.deployment-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'workspace'), agentDir = join(dir, 'profile');
  const outside = join(dir, 'elsewhere'), other = join(dir, 'other');
  const installation = join(dir, 'node_modules/@agegr/pi-web');
  const extension = join(agentDir, 'extensions/pi-codex-permissions');
  for (const target of [cwd, outside, other, installation, extension]) await mkdir(target, { recursive: true });
  const credentials = join(agentDir, 'auth.json');
  const config = join(agentDir, 'codex-permissions.json');
  const secret = join(other, 'private');
  await writeFile(config, JSON.stringify({ privatePaths: [secret] }));
  await writeFile(credentials, 'FAKE_AUTH_MARKER');
  await writeFile(secret, 'FAKE_SECRET_MARKER');
  await writeFile(join(extension, 'index.ts'), 'protected');
  await writeFile(join(outside, 'manual.md'), 'documentation');
  await writeFile(join(installation, 'package.json'), '{"name":"@agegr/pi-web"}');
  await symlink(credentials, join(cwd, 'alias'));
  await symlink(outside, join(cwd, 'redirect'));
  return { cwd, agentDir, outside, other, extension, config, secret, credentials, installation,
    access: { agentDir, installation } };
}

test('host reads, automatic Pi writes and protected mounts are independent of network permission', async t => {
  const { cwd, access, agentDir, installation, credentials, config, extension, secret } = await fixture(t);
  const entry = join(installation, 'launcher.js');
  await writeFile(entry, '');
  assert.equal(piInstallation(entry), installation);
  assert.equal(piInstallation(join(cwd, 'alias')), undefined);
  for (const network of [true, false]) {
    const configText = profile(cwd, network, access);
    for (const [path, mode] of [['/', 'read'], [agentDir, 'write'], [installation, 'write'],
      [credentials, 'none'], [secret, 'none'], [config, 'read'], [extension, 'read'],
      [join(agentDir, 'mcp-auth.json'), 'none'], [join(agentDir, 'models.json'), 'none']]) {
      assert.ok(configText.includes(JSON.stringify(path) + ' = "' + mode + '"'), path);
    }
  }
});

test('protected files cannot be requested through aliases, traversal or grants to ancestors', async t => {
  const { cwd, access, credentials, config, extension, agentDir, secret, outside } = await fixture(t);
  const policy = filesystem(cwd, access);
  for (const path of [credentials, secret, join(cwd, 'alias'), resolve(cwd, '../profile/auth.json')]) {
    assert.throws(() => checkPath(policy, path), /Protected/);
    assert.throws(() => writePlan(policy, { kind: 'file', path }), /Protected/);
  }
  for (const path of [config, join(extension, 'index.ts'), join(agentDir, 'trust.json')]) {
    assert.throws(() => writePlan(policy, { kind: 'file', path }), /Protected/);
  }
  for (const path of ['/', '/tmp', 'relative', outside + '/../other', join(cwd, 'redirect'),
    join(outside, 'missing'), resolve(outside, '..')]) {
    assert.throws(() => writePlan(policy, { kind: 'bash', path }));
  }
  await writeFile(config, '{"privatePaths":["relative"]}');
  assert.throws(() => profile(cwd, false, access), /absolute/);
});

test('only the requested outside root is added; sibling roots remain read-only', async t => {
  const { cwd, access, outside, other, agentDir, installation } = await fixture(t);
  const policy = filesystem(cwd, access);
  for (const dir of [cwd, agentDir, installation]) {
    assert.equal(writePlan(policy, { kind: 'file', path: join(dir, 'README.md') }), undefined);
  }
  for (const request of [{ kind: 'bash', path: outside }, { kind: 'file', path: join(outside, 'sub/note') }]) {
    const plan = writePlan(policy, request);
    const rules = mountRules(policy, plan);
    assert.equal(rules.get(outside), 'write');
    assert.ok(!rules.has(other));
    assert.ok(!mountRules(policy).has(outside));
  }
});

test('Codex isolates concurrent reads without exposing an empty default policy', async t => {
  const { cwd, agentDir, config, access, outside } = await fixture(t, true);
  await rm(config);
  const stage = await mkdtemp(join(agentDir, 'stage-'));
  await installDefaultPolicy(agentDir, stage);
  await rm(stage, { recursive: true });
  // Keep the first set of native mounts alive throughout the second read.
  const ready = Promise.withResolvers();
  const first = run(cwd, [...shell, 'echo ready; until test -e done; do sleep 0.05; done'], {
    access, timeout: 10, onData: data => {
      if (data.toString().includes('ready')) ready.resolve();
    },
  });
  try {
    await Promise.race([ready.promise, first.then(r => assert.fail(r.stderr || 'Sandbox exited early'))]);
    assert.deepEqual(await loadFallback(config), []);
    const bytes = await fileOps(cwd, undefined, access).readFile(join(outside, 'manual.md'));
    assert.equal(bytes.toString(), 'documentation');
  } finally {
    await writeFile(join(cwd, 'done'), '');
    const result = await first;
    assert.equal(result.exitCode, 0, result.stderr);
  }
});

test('Codex isolates protected files with broad reads and one-use outside write approval', async t => {
  const { cwd, access, outside, other, extension, agentDir, installation, config, secret, credentials } =
    await fixture(t, true);
  const prompts = [];
  let answer = false;
  access.confirm = async request => { prompts.push(request); return answer; };
  const ops = fileOps(cwd, undefined, access);
  const web = join(agentDir, 'web-search.json');
  await writeFile(web, '{"exaApiKey":"SYNTHETIC_WEB_KEY"}');
  const bash = (command, path) => bashOps(cwd, false, access, path).exec(command, cwd, {});
  const manual = join(outside, 'manual.md');
  assert.equal((await ops.readFile(manual)).toString(), 'documentation');
  assert.equal((await run(cwd, ['/usr/bin/cat', manual], { access })).stdout.toString(), 'documentation');
  for (const path of [join(agentDir, 'AGENTS.md'), join(installation, 'README.md'), join(cwd, 'work')]) {
    await ops.writeFile(path, 'updated');
    assert.equal(await readFile(path, 'utf8'), 'updated');
  }
  for (const path of [credentials, web, secret, join(cwd, 'alias')]) {
    await assert.rejects(ops.readFile(path), /Protected/);
    await assert.rejects(ops.writeFile(path, 'bad'), /Protected/);
    const result = await run(cwd, ['/usr/bin/cat', path], { access });
    assert.equal(result.stdout.length, 0);
  }
  for (const path of [join(extension, 'index.ts'), config, credentials, web]) {
    const original = await readFile(path);
    const reply = await run(cwd, [...shell, 'echo bad > "$1"', 'test', path], { access });
    assert.notEqual(reply.exitCode, 0);
    assert.deepEqual(await readFile(path), original);
  }
  assert.equal(prompts.length, 0);
  assert.notEqual((await bash('echo bad > ../elsewhere/manual.md')).exitCode, 0);
  await assert.rejects(bash('echo bad > ../elsewhere/manual.md', outside), /approval/);
  assert.equal(await readFile(manual, 'utf8'), 'documentation');
  const dest = join(outside, 'new/file.md');
  await ops.mkdir(join(outside, 'new'));
  await assert.rejects(ops.writeFile(dest, 'denied'), /approval/);
  await assert.rejects(readFile(join(outside, 'new')), { code: 'ENOENT' });
  answer = true;
  await ops.mkdir(join(outside, 'new'));
  await ops.writeFile(dest, 'accepted');
  assert.equal(await readFile(dest, 'utf8'), 'accepted');
  assert.equal(prompts.at(-1).content, 'accepted');
  assert.equal(prompts.at(-1).path, dest);
  assert.equal((await bash('echo approved > ../elsewhere/manual.md', outside)).exitCode, 0);
  assert.notEqual((await bash('echo bad > ../other/unapproved', outside)).exitCode, 0);
  await assert.rejects(readFile(join(other, 'unapproved')), { code: 'ENOENT' });
  assert.notEqual((await bash('echo bad > ../elsewhere/manual.md')).exitCode, 0);
  assert.equal(await readFile(manual, 'utf8'), 'approved\n');
});
