import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFile, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { installDefaultPolicy, stageBuild } from '../scripts/stage.mjs';
import { loadFallback } from '../src/review.js';

async function fixture(t) {
  const dir = await mkdtemp(resolve('.deployment-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('deployment publishes a private default policy once and never repairs or replaces user policy', async t => {
  const agent = await fixture(t);
  const config = join(agent, 'codex-permissions.json');
  async function install() {
    const stage = await mkdtemp(join(agent, 'stage-'));
    try { return await installDefaultPolicy(agent, stage); }
    finally { await rm(stage, { recursive: true, force: true }); }
  }
  const results = await Promise.all([install(), install()]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal((await stat(config)).mode & 0o777, 0o600);
  assert.deepEqual(await loadFallback(config), []);
  assert.deepEqual(JSON.parse(await readFile(config, 'utf8')), {
    reviewer: { primary: 'guardian', fallback: [] },
  });
  for (const existing of ['{"privatePaths":["/example/private"]}', '', '{']) {
    await writeFile(config, existing);
    assert.equal(await install(), false);
    assert.equal(await readFile(config, 'utf8'), existing);
    if (!existing.endsWith('}')) await assert.rejects(loadFallback(config), SyntaxError);
  }
});

async function load(target) {
  const manifest = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'));
  assert.equal(manifest.pi.extensions.length, 1);
  const entry = join(target, manifest.pi.extensions[0]);
  const runtime = dirname(entry);
  const commands = {};
  const pi = {
    on() {},
    registerCommand(name, spec) { commands[name] = spec.handler; },
    getCommands: () => [{ name: 'permissions', sourceInfo: { path: entry } }],
  };
  const messages = [];
  const ctx = { hasUI: true, ui: { notify: text => messages.push(text) } };
  const module = await import(pathToFileURL(join(runtime, 'src/permissions.js')));
  module.registerPermissions(pi, join(target, 'absent.json'));
  const sandbox = await import(pathToFileURL(join(runtime, 'src/sandbox.js')));
  assert.ok(sandbox.binary.startsWith(join(runtime, 'node_modules') + '/'));
  assert.ok((await readFile(entry, 'utf8')).includes('./src/permissions.js'));
  await commands.permissions('status', ctx);
  await commands['codex-permissions-info']('', ctx);
  assert.ok(messages[1].includes(entry));
  return { module, status: messages[0] };
}

test('staging updates transitive module paths at the same install location without reusing old code', async t => {
  const dir = await fixture(t);
  const target = join(dir, 'installed');
  const source = await stageBuild(process.cwd(), join(dir, 'source'));
  const first = await stageBuild(source.runtime, target);
  assert.equal(first.build, source.build);
  const a = await load(target);
  assert.ok(a.status.includes('Build: ' + first.build));

  // A change in an imported file alone must invalidate the entire graph.
  await appendFile(join(source.runtime, 'src/prompts.js'), '\n// new revision\n');
  const next = join(dir, 'next');
  const second = await stageBuild(source.runtime, next);
  assert.notEqual(first.build, second.build);
  await rename(target, join(dir, 'previous'));
  await rename(next, target);
  const b = await load(target);
  assert.notEqual(a.module, b.module);
  assert.ok(b.status.includes('Build: ' + second.build));
  assert.ok(!b.status.includes(first.build));
});

test('Pi CLI discovers the versioned manifest and reports the running build', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-build-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agent = join(dir, 'agent');
  const target = join(agent, 'extensions', 'pi-codex-permissions');
  const { build, runtime } = await stageBuild(process.cwd(), target);
  // Give print mode a model for startup, never a real account or endpoint.
  await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { fake: {
    api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'dummy', models: [{ id: 'unused' }],
  } } }));
  // Print mode uses either stream. A regular file also works in sandboxes
  // where a Node child cannot write to the parent's socket-backed pipes.
  const log = join(dir, 'report.txt');
  const output = await open(log, 'wx', 0o600);
  let result;
  try {
    result = spawnSync('pi', [
      '--agent-dir', agent, '--model', 'fake/unused', '--no-mcp', '-nbt', '-ns', '-nc', '-np',
      '--no-session', '-p', '/codex-permissions-info',
    ], { cwd: dir, timeout: 15000, stdio: ['ignore', output.fd, output.fd],
      env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH, PI_OFFLINE: '1' } });
  } finally {
    await output.close();
  }
  if (result.error) throw result.error;
  const report = await readFile(log, 'utf8');
  assert.equal(result.status, 0, report);
  const lines = report.split(/\r?\n/);
  assert.ok(lines.includes('Build: ' + build), report);
  assert.ok(lines.includes('Module: ' + JSON.stringify(join(runtime, 'src/permissions.js'))), report);
  assert.ok(lines.includes('/permissions: ' + JSON.stringify(join(runtime, 'index.ts'))), report);
});
