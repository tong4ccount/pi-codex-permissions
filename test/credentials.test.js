import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { redactedReads, registerCredentials } from '../src/credentials.js';
import { registerPermissions } from '../src/permissions.js';
import { checkPath, filesystem, mountRules } from '../src/filesystem.js';

const secret = 'EXAMPLE_KEY_SENTINEL', other = 'OTHER_PRIVATE_VALUE';
async function fixture(t) {
  const root = await mkdtemp(resolve('.deployment-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'project'), agentDir = join(root, 'profile');
  await mkdir(cwd);
  await mkdir(agentDir);
  const path = join(agentDir, 'web-search.json'), config = join(agentDir, 'codex-permissions.json');
  const original = { provider: 'exa', exaApiKey: secret, proxy: other };
  await writeFile(path, JSON.stringify(original), { mode: 0o600 });
  const events = {}, commands = {}, dialogs = [], sent = [], notifications = [];
  const pi = {
    on(name, handler) { (events[name] ??= []).push(handler); },
    registerCommand(name, spec) { commands[name] = spec.handler; },
    sendMessage(message, opts) { sent.push({ message: { role: 'custom', ...message }, opts }); },
  };
  let version = 1, session = 'first', idle = true;
  const ctx = {
    cwd, model: { provider: 'test-provider', id: 'actor', baseUrl: 'http://localhost' },
    sessionManager: { getSessionId: () => session }, hasUI: true, isIdle: () => idle,
    get modelRegistry() { assert.fail('No reviewer should be invoked'); },
    ui: {
      confirm: async (title, message) => { dialogs.push({ title, message }); return true; },
      notify: message => notifications.push(message), setStatus() {},
      select: async (_, items) => items[1],
    },
  };
  const access = { agentDir };
  const { confirm, approvalSignal } = registerPermissions(pi, config);
  const request = registerCredentials(pi, {
    access, workspace: x => x, revision: () => version, approvalSignal, confirm,
  });
  const ops = redactedReads({ readFile: async p => 'ordinary:' + p }, cwd, access);
  const fire = (name, event) => events[name].map(fn => fn(event, ctx)).at(-1);
  const reveal = (field = 'exaApiKey', signal) => request({ path, reveal: field }, ctx, signal);
  const context = (messages = sent.map(e => e.message)) => fire('context', { messages })?.messages ?? messages;
  return { path, config, cwd, access, ops, request, ctx, dialogs, notifications, sent, reveal, context, fire,
    change: () => version++, switch: () => { session = 'second'; }, busy: () => { idle = false; },
    manual: () => commands.permissions('', ctx), command: args => commands.reveal(args, ctx) };
}

test('normal credential reads project typed settings, never arbitrary keys, strings or subtrees', async t => {
  const f = await fixture(t);
  await writeFile(f.path, JSON.stringify({
    provider: 'exa', exaApiKey: secret, model: secret, searchProvider: other, maxResults: 10,
    webSearch: { enabled: true, allowedProviders: ['brave', secret], [secret]: 'x' },
    tools: { webSearch: { enabled: secret }, [other]: { enabled: true } },
    fetch: { defaultMode: 'raw', allowedModes: ['answer', other] },
    autoOpenBrowser: false, proxy: 'https://user:' + secret + '@example.org',
    headers: { Authorization: other }, [secret]: other, unknown: { provider: 'exa' },
  }));
  await f.ops.access(f.path);
  const json = (await f.ops.readFile(f.path)).toString();
  for (const value of [secret, other, 'example.org', 'Authorization', 'unknown']) assert.ok(!json.includes(value));
  const result = JSON.parse(json);
  assert.equal(result.exaApiKey, '[REDACTED]');
  assert.equal(result.provider, 'exa');
  assert.equal(result.searchProvider, '[REDACTED]');
  assert.equal(result.maxResults, 10);
  assert.equal(result.autoOpenBrowser, false);
  assert.equal(result.tools.webSearch.enabled, '[REDACTED]');
  assert.deepEqual(result.webSearch.allowedProviders, ['brave', '[REDACTED]']);
  assert.deepEqual(result.fetch.allowedModes, ['answer', '[REDACTED]']);
  assert.equal(await f.ops.readFile('/ordinary'), 'ordinary:/ordinary');
  assert.equal(f.dialogs.length, 0);
  const policy = filesystem(f.cwd, f.access);
  assert.equal(mountRules(policy).get(f.path), 'none');
  for (const write of [false, true]) assert.throws(() => checkPath(policy, f.path, write), /Protected/);
});

test('sensitive invalid input never leaks through parser errors or an unsupported reveal', async t => {
  const f = await fixture(t);
  for (const raw of ['{"' + secret + '": ' + other, '[]', 'null', Buffer.from([255]), 'x'.repeat(131073)]) {
    await writeFile(f.path, raw);
    await assert.rejects(f.ops.readFile(f.path), { message: 'Cannot inspect this protected configuration.' });
  }
  for (const input of [{ reveal: 'x.y' }, { reveal: '' }, { reveal: 'x\n' }, { reveal: '*', offset: 1 },
    { path: join(f.access.agentDir, 'auth.json'), reveal: '*' }, { reveal: '__proto__' }]) {
    await assert.rejects(f.request({ path: f.path, ...input }, f.ctx), /denied/);
  }
  assert.equal(f.dialogs.length, 0);
  assert.equal(f.sent.length, 0);
});

test('explicit masks and links override both redaction and approved reads', async t => {
  const f = await fixture(t);
  const blocked = async () => {
    await assert.rejects(f.ops.readFile(f.path), /Cannot inspect/);
    await assert.rejects(f.reveal(), /denied/);
    assert.equal(f.dialogs.length, 0);
  };
  await writeFile(f.config, JSON.stringify({ privatePaths: [f.path] }));
  await blocked();
  await rm(f.config);
  const alias = join(f.access.agentDir, 'auth.json');
  await symlink(f.path, alias);
  await blocked();
  await rm(alias);
  await link(f.path, alias);
  await blocked();
  await rm(f.path);
  await symlink(alias, f.path);
  await blocked();
});

test('both modes require human consent; only the next matching context sees the chosen field', async t => {
  const f = await fixture(t);
  for (const mode of ['auto', 'manual']) {
    if (mode === 'manual') await f.manual();
    const response = await f.reveal();
    const dialog = f.dialogs.at(-1);
    for (const s of [f.path, 'exaApiKey', 'test-provider', 'actor', 'cannot be undone']) {
      assert.ok(dialog.message.includes(s));
    }
    const { message, opts } = f.sent.at(-1);
    assert.equal(opts.deliverAs, 'steer');
    assert.equal(message.display, false);
    assert.equal(f.context([]).length, 0);
    const disclosed = f.context([message])[0].content;
    assert.ok(disclosed.includes(secret));
    assert.ok(!disclosed.includes(other));
    assert.ok(!JSON.stringify([response, f.dialogs, f.sent, f.context()]).includes(secret));
  }
  assert.equal(f.dialogs.length, 2);
});

test('idle reveal command requires confirmation, binds its new turn, distinguishes whole file', async t => {
  const f = await fixture(t);
  await f.command(f.path);
  assert.match(f.dialogs[0].message, /ALL fields/);
  const { message, opts } = f.sent[0];
  assert.equal(opts.triggerTurn, true);
  f.change();
  f.fire('before_agent_start', { messageType: 'custom', message });
  const raw = f.context()[0].content;
  assert.ok(raw.includes(secret) && raw.includes(other));
  await f.command(f.path + ' exaApiKey');
  f.fire('before_agent_start', { messageType: 'user' });
  assert.ok(!JSON.stringify(f.context()).includes(secret));
  f.busy();
  await f.command(f.path);
  assert.equal(f.sent.length, 2);
});

test('no UI, refusal, dismissal, cancellation and stale dialogs discard every request', async t => {
  const f = await fixture(t);
  f.ctx.hasUI = false;
  await assert.rejects(f.reveal(), /denied/);
  f.ctx.hasUI = true;
  for (const answer of [false, undefined, 'yes']) {
    f.ctx.ui.confirm = () => answer;
    await assert.rejects(f.reveal(), /denied/);
  }
  const controller = new AbortController();
  for (const change of [f.change, f.switch, f.manual, () => writeFile(f.path, '{}'),
    () => controller.abort()]) {
    f.ctx.ui.confirm = async () => { await change(); return true; };
    await assert.rejects(f.reveal('exaApiKey', controller.signal), /denied/);
  }
  assert.equal(f.sent.length, 0);
});

test('post-approval changes or cancellation prevent delivery and never leave a reusable ticket', async t => {
  for (const change of [f => f.change(), f => f.switch(), f => f.manual(),
    f => { f.ctx.model.id = 'different'; }, f => f.fire('agent_end', {}),
    f => writeFile(f.path, JSON.stringify({ exaApiKey: other })),
    f => writeFile(f.config, JSON.stringify({ privatePaths: [f.path] }))]) {
    const f = await fixture(t);
    await f.reveal();
    await change(f);
    for (const value of [secret, other]) assert.ok(!JSON.stringify(f.context()).includes(value));
  }
});
