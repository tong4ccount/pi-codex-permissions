import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { registerCustomization } from '../src/customize.js';
import { workspace } from '../src/sandbox.js';

const policy = '## Git policy\n\n- Only commit on request.\n';

async function fixture(t) {
  const parent = await mkdtemp(resolve('.customize-test-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const agentDir = join(parent, 'agent');
  const cwd = join(parent, 'project');
  await mkdir(agentDir, { mode: 0o700 });
  await mkdir(cwd);
  const state = { draft: Buffer.from(policy), reads: 0, revision: 0, prompts: [], notices: [] };
  const controller = new AbortController();
  const ctx = { cwd, isIdle: () => true, hasUI: true, ui: {
    notify: (msg, kind) => state.notices.push({ msg, kind }),
    confirm: async (title, message, options) => {
      state.prompts.push({ title, message, options });
      return true;
    },
  } };
  let run;
  registerCustomization({ registerCommand(name, spec) {
    assert.equal(name, 'apply-customization');
    run = (arg = 'AGENTS.md') => spec.handler(arg, ctx);
  } }, {
    agentDir, workspace: path => path, revision: () => state.revision,
    approvalSignal: () => controller.signal,
    operations: (dir, signal) => ({
      async readFile(path) {
        state.reads++;
        assert.equal(dir, cwd);
        assert.equal(signal, controller.signal);
        state.lastSource = path;
        return state.draft;
      },
    }),
  });
  return { state, ctx, controller, run, agentDir, target: join(agentDir, 'AGENTS.md') };
}

test('global instructions require explicit, single-use UI confirmation and append only once', async t => {
  const { run, state, ctx, target } = await fixture(t);
  await writeFile(target, 'Original', { mode: 0o600 });
  await run();
  assert.equal(state.lastSource, join(ctx.cwd, '.pi-customize/AGENTS.md'));
  assert.equal(state.reads, 2);
  assert.equal(state.prompts.length, 1);
  const { message, options } = state.prompts[0];
  assert.ok(message.includes(target) && message.includes('Append to') && message.includes(policy));
  assert.equal(options.timeout, 90000);
  await run();
  state.draft = Buffer.from('## Git policy\n\n- Different rules.\n');
  await run();
  assert.equal(state.prompts.length, 1);
  assert.equal(await readFile(target, 'utf8'), 'Original\n\n' + policy);
});

test('Codex isolates customization draft reads from a separate mock profile', async t => {
  const parent = await mkdtemp('/tmp/pi-customize-test-');
  t.after(() => rm(parent, { recursive: true, force: true }));
  const agentDir = join(parent, 'profile'), cwd = join(parent, 'project');
  const draft = join(cwd, '.pi-customize/AGENTS.md');
  const target = join(agentDir, 'AGENTS.md');
  const secret = join(agentDir, 'auth.json');
  await mkdir(agentDir, { mode: 0o700 });
  await mkdir(join(cwd, '.pi-customize'), { recursive: true });
  await writeFile(secret, 'mock private data');
  await symlink(secret, draft);
  let handler, confirmations = 0;
  const controller = new AbortController();
  registerCustomization({ registerCommand(_, spec) { handler = spec.handler; } }, {
    agentDir, workspace: dir => workspace(dir, agentDir),
    approvalSignal: () => controller.signal, revision: () => 1,
  });
  const ctx = { cwd, hasUI: true, isIdle: () => true, ui: {
    notify() {},
    confirm: async () => { confirmations++; return true; },
  } };
  await handler('AGENTS.md', ctx);
  assert.equal(confirmations, 0);
  await assert.rejects(readFile(target), { code: 'ENOENT' });
  await rm(draft);
  await writeFile(draft, policy);
  await handler('AGENTS.md', ctx);
  assert.equal(confirmations, 1);
  assert.equal(await readFile(target, 'utf8'), policy);
  assert.equal(await readFile(secret, 'utf8'), 'mock private data');
});

test('no UI, busy agent, cancellation, denial, stale session or changed draft cannot publish', async t => {
  for (const scenario of ['headless', 'busy', 'timeout', 'deny', 'nonboolean', 'abort', 'new turn', 'draft']) {
    const { run, state, ctx, controller, agentDir } = await fixture(t);
    ctx.hasUI = scenario !== 'headless';
    ctx.isIdle = () => scenario !== 'busy';
    ctx.ui.confirm = async () => {
      if (scenario === 'deny') return false;
      if (scenario === 'timeout') return undefined;
      if (scenario === 'nonboolean') return 'yes';
      if (scenario === 'abort') controller.abort();
      if (scenario === 'new turn') state.revision++;
      if (scenario === 'draft') state.draft = Buffer.from('not reviewed');
      return true;
    };
    await run('skills/demo/SKILL.md');
    assert.deepEqual(await readdir(agentDir), [], scenario);
    if (['headless', 'busy'].includes(scenario)) assert.equal(state.reads, 0);
  }
});

test('only designated Markdown targets are reachable; invalid text never prompts', async t => {
  const { run, state, agentDir } = await fixture(t);
  for (const name of ['', '../AGENTS.md', '/AGENTS.md', 'skills/../SKILL.md', 'prompts/foo/bar.md',
    'skills/test/helper.sh', 'extensions/test.ts', 'auth.json', 'settings.json',
    'codex-permissions.json', 'prompts/../../auth.md', 'prompts/evil.md\nAGENTS.md']) await run(name);
  assert.equal(state.reads, 0);
  for (const draft of [' ', 'ok\u202ehidden', 'x\u001b[31m', 'x'.repeat(12001), [255]]) {
    state.draft = Buffer.from(draft);
    await run();
  }
  assert.equal(state.prompts.length, 0);
  assert.deepEqual(await readdir(agentDir), []);
});

test('an approval cannot follow a destination redirected while the dialog was open', async t => {
  const { run, ctx, agentDir, state } = await fixture(t);
  const prompts = join(agentDir, 'prompts');
  const other = join(agentDir, 'other');
  await mkdir(other, { mode: 0o700 });
  ctx.ui.confirm = async () => {
    await symlink(other, prompts);
    return true;
  };
  await run('prompts/changed.md');
  assert.equal(state.notices.at(-1).kind, 'error');
  assert.deepEqual(await readdir(other), []);
});

test('skills and prompts support creation and reviewed replacement with literal Markdown', async t => {
  const { run, state, agentDir } = await fixture(t);
  for (const name of ['skills/demo/SKILL.md', 'prompts/wrap.md']) {
    state.draft = Buffer.from('old contents');
    await run(name);
    assert.equal(await readFile(join(agentDir, name), 'utf8'), 'old contents');
    state.draft = Buffer.from('```\n![image](https://example.com)\n## fake heading');
    await run(name);
    const { message } = state.prompts.at(-1);
    assert.ok(message.includes('Replace') && message.includes('old contents'));
    assert.ok(message.endsWith('````text\n' + state.draft + '\n````'));
    assert.deepEqual(await readFile(join(agentDir, name)), state.draft);
  }
});

test('links, executable files and changed targets are rejected without touching their contents', async t => {
  const { run, state, ctx, agentDir, target } = await fixture(t);
  const secret = join(agentDir, 'auth.json');
  await writeFile(secret, 'private', { mode: 0o600 });
  await symlink(agentDir, join(agentDir, 'prompts'));
  await run('prompts/test.md');
  await symlink(secret, target);
  await run();
  await rm(target);
  await link(secret, target);
  await run();
  await rm(target);
  await writeFile(target, 'original', { mode: 0o700 });
  await run();
  assert.equal(state.prompts.length, 0);
  assert.equal(await readFile(secret, 'utf8'), 'private');
  await chmod(target, 0o600);
  ctx.ui.confirm = async () => {
    await writeFile(target, 'external update');
    return true;
  };
  await run();
  assert.equal(await readFile(target, 'utf8'), 'external update');
  assert.equal(state.notices.at(-1).kind, 'error');
  assert.deepEqual((await readdir(agentDir)).sort(), ['AGENTS.md', 'auth.json', 'prompts']);
});
