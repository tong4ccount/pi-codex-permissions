import test from 'node:test';
import assert from 'node:assert/strict';
import { registerPermissions } from '../src/permissions.js';
import { decide } from '../src/review.js';

const manual = 'Ask me for approval', auto = 'Approve for me';
const request = { userRequest: 'Get public docs', command: 'curl https://example.com',
  cwd: '/workspace', network: true };

function session(config = new URL('./absent-config.json', import.meta.url)) {
  const events = {}, statuses = [], notices = [], prompts = [];
  const commands = {};
  const { reviewNetwork: review, writeApproval } = registerPermissions({
    on(name, handler) { events[name] = handler; },
    registerCommand(name, spec) { commands[name] = spec.handler; },
    getCommands: () => [
      { name: 'permissions', sourceInfo: { path: '/first/index.ts' } },
      { name: 'permissions:1', sourceInfo: { path: '/second/index.ts' } },
      { name: 'other', sourceInfo: { path: '/unrelated/index.ts' } },
    ],
  }, config);
  const ctx = {
    hasUI: true,
    modelRegistry: { getApiKeyForProvider: async () => undefined },
    ui: {
      setStatus: (_, status) => statuses.push(status),
      notify: text => notices.push(text),
      confirm: async (title, message, options) => {
        prompts.push({ title, message, options });
        return true;
      },
    },
  };
  events.session_start({}, ctx);
  return { ctx, events, statuses, notices, prompts, review: signal => review(request, ctx, signal),
    writes: (valid = () => true) => writeApproval(ctx, undefined, valid),
    status: () => commands.permissions('status', ctx),
    info: () => commands['codex-permissions-info']('', ctx),
    choose(choice) {
      ctx.ui.select = async (_, options) => {
        if (choice) assert.ok(options.includes(choice));
        return choice;
      };
      return commands.permissions('', ctx);
    },
  };
}

test('build info identifies both permission commands, independently of status and config', async () => {
  const s = session(new URL('../package.json', import.meta.url));
  await s.info();
  const report = s.notices[0];
  assert.match(report, /Build: development/);
  assert.ok(report.includes('Process: ' + process.pid));
  assert.ok(report.includes('/permissions: "/first/index.ts"'));
  assert.ok(report.includes('/permissions:1: "/second/index.ts"'));
  assert.doesNotMatch(report, /unrelated/);
});

test('selector updates the footer and chain, dismiss preserves mode, reload resets it', async () => {
  const s = session();
  assert.match(s.statuses.at(-1), /workspace and Pi writes · auto-review$/);
  await s.status();
  assert.match(s.notices.at(-1), /Guardian → human confirmation/);
  assert.match(s.notices.at(-1), /External reviews: Guardian for eligible tools/);
  assert.match(s.notices.at(-1), /Build: development/);
  await s.choose(manual);
  await s.choose(undefined);
  await s.status();
  assert.match(s.notices.at(-1), /Human confirmation only/);
  assert.match(s.statuses.at(-1), /workspace and Pi writes · manual$/);
  await s.choose(auto);
  assert.match(s.statuses.at(-1), /auto-review$/);
  await s.choose(manual);
  s.events.session_shutdown();
  s.events.session_start({ reason: 'reload' }, s.ctx);
  assert.match(s.statuses.at(-1), /auto-review$/);
});

test('manual mode bypasses reviewer config and credentials, asks for each command, denies headless', async () => {
  // Valid JSON but invalid reviewer configuration, deliberately unread by this path.
  const s = session(new URL('../package.json', import.meta.url));
  Object.defineProperty(s.ctx, 'modelRegistry', { get() { assert.fail('accessed credentials'); } });
  await s.choose(manual);
  assert.deepEqual(await s.review(), { reviewer: 'human', allowed: true });
  assert.deepEqual(await s.review(), { reviewer: 'human', allowed: true });
  assert.equal(s.prompts.length, 2);
  const { title, message, options } = s.prompts[0];
  assert.equal(title, 'Allow network access for this command once?');
  assert.ok(message.includes(request.command) && message.includes(request.cwd));
  assert.equal(options.timeout, 90000);
  s.ctx.ui.confirm = async () => false;
  assert.equal((await s.review()).allowed, false);
  s.ctx.hasUI = false;
  s.ctx.ui.confirm = () => assert.fail('headless prompt');
  assert.equal((await s.review()).allowed, false);
});

test('RPC network confirmation sends the Markdown layout to Pi', async () => {
  const s = session();
  s.ctx.mode = 'rpc';
  await s.choose(manual);
  await s.review();
  assert.ok(s.prompts[0].message.includes('```bash\n' + request.command + '\n```'));
});

test('manual mode never polls an available AI reviewer; unknown modes deny', async () => {
  const calls = [];
  const options = { request, fallback: ['fake/model'],
    guardian: async () => { calls.push('guardian'); return 'allow'; },
    registry: { find() { calls.push('fallback'); } },
    confirm: async (_, reason) => { calls.push(reason); return false; } };
  assert.equal((await decide({ ...options, mode: 'manual' })).allowed, false);
  assert.equal((await decide({ ...options, mode: 'invalid' })).allowed, false);
  assert.deepEqual(calls, ['manual']);
});

test('switching to manual aborts pending AI review; switching back restores normal routing', async () => {
  const s = session();
  const started = Promise.withResolvers();
  s.ctx.modelRegistry.getApiKeyForProvider = () => {
    started.resolve();
    return new Promise(() => {});
  };
  const pending = s.review();
  await started.promise;
  await s.choose(manual);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(s.prompts.length, 0);
  await s.choose(auto);
  let calls = 0;
  s.ctx.modelRegistry.getApiKeyForProvider = async () => { calls++; return undefined; };
  assert.equal((await s.review()).allowed, true);
  assert.equal(calls, 1);
  assert.match(s.prompts[0].message, /Reviewers unavailable/);
});

test('outside writes always ask a human and show exact content, directory and command', async () => {
  const s = session();
  const file = { kind: 'file', cwd: '/project', path: '/elsewhere/note', content: 'hello\n```\n## injected' };
  Object.defineProperty(s.ctx, 'modelRegistry', { get() { assert.fail('reviewer used'); } });
  assert.equal(await s.writes().confirm(file), true);
  assert.ok(s.prompts[0].message.includes('````text\n' + file.content + '\n````'));
  assert.ok(s.prompts[0].message.includes(file.path));
  await s.choose(manual);
  const cmd = { kind: 'bash', cwd: '/project', path: '/elsewhere', command: 'echo x\necho last', network: true };
  assert.equal(await s.writes().confirm(cmd), true);
  assert.ok(s.prompts[1].message.includes(cmd.command));
  assert.ok(s.prompts[1].message.includes(cmd.path));
  assert.match(s.prompts[1].message, /Network access is also enabled/);
  s.ctx.ui.confirm = async () => undefined;
  assert.equal(await s.writes().confirm(file), false);
  s.ctx.hasUI = false;
  s.ctx.ui.confirm = () => assert.fail('headless prompt');
  assert.equal(await s.writes().confirm(file), false);
});

test('write confirmations serialize and discard stale, queued and cancelled decisions', async () => {
  const s = session();
  const file = { kind: 'file', cwd: '/project', path: '/outside/test', content: 'a' };
  const answer = Promise.withResolvers(), started = Promise.withResolvers();
  let shown = 0, valid = true;
  s.ctx.ui.confirm = async () => { shown++; started.resolve(); return answer.promise; };
  const first = s.writes(() => valid).confirm(file);
  await started.promise;
  const second = s.writes(() => valid).confirm(file);
  valid = false;
  answer.resolve(true);
  await Promise.all([first, second].map(p => assert.rejects(p, /context changed/)));
  assert.equal(shown, 1);
  const old = s.writes();
  await s.choose(manual);
  await assert.rejects(old.confirm(file), { name: 'AbortError' });
});

test('late confirmation cannot authorize after mode change, cancellation or shutdown', async () => {
  for (const action of ['switch', 'cancel', 'shutdown']) {
    const s = session();
    await s.choose(manual);
    const controller = new AbortController();
    const answer = Promise.withResolvers();
    const shown = Promise.withResolvers();
    s.ctx.ui.confirm = (_, __, opts) => { shown.resolve(opts.signal); return answer.promise; };
    const pending = s.review(controller.signal);
    const dialogSignal = await shown.promise;
    if (action === 'switch') await s.choose(auto);
    if (action === 'cancel') controller.abort();
    if (action === 'shutdown') s.events.session_shutdown();
    assert.equal(dialogSignal.aborted, true);
    answer.resolve(true);
    await assert.rejects(pending, { name: 'AbortError' });
  }
});
