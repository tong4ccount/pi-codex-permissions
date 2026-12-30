import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { stageBuild } from '../scripts/stage.mjs';

async function fixture(t) {
  const dir = await mkdtemp(resolve('.deployment-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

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
  const run = promisify(execFile)('pi', [
    '--agent-dir', agent, '--model', 'fake/unused', '--no-mcp', '-nbt', '-ns', '-nc', '-np',
    '--no-session', '-p', '/codex-permissions-info',
  ], { cwd: dir, timeout: 15000, env: { HOME: dir, PATH: process.env.PATH, PI_OFFLINE: '1' } });
  run.child.stdin.end();
  const { stdout, stderr } = await run;
  // Pi can route extension diagnostics to stderr in print mode.
  const report = [stdout, stderr].join('\n');
  const lines = report.split(/\r?\n/);
  assert.ok(lines.includes('Build: ' + build), report);
  assert.ok(lines.includes('Module: ' + JSON.stringify(join(runtime, 'src/permissions.js'))), report);
  assert.ok(lines.includes('/permissions: ' + JSON.stringify(join(runtime, 'index.ts'))), report);
});
