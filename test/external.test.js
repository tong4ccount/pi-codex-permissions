import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { registerToolGate } from '../src/external.js';
import { registerPermissions } from '../src/permissions.js';

const adapterPath = '/agent/extensions/permissions/index.ts';
const provider = { source: 'auto', path: '/agent/extensions/demo.ts' };
const call = (id = 'c1', name = 'demo') => ({
  type: 'tool_call', toolName: name, toolCallId: id, input: { items: [{ text: 'hello' }] },
});

async function fixture(t, assess, userRequest = 'Read the sample PDF') {
  const dir = await mkdtemp(resolve('.external-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configFile = dir + '/config.json';
  const hooks = {}, commands = {}, prompts = [], executed = [];
  const tool = { name: 'demo', exposure: 'direct', sourceInfo: { scope: 'user', ...provider } };
  const tools = [tool, { name: 'codemode', sourceInfo: { source: 'builtin', path: 'builtin:codemode' } }];
  const agent = new AbortController();
  const ctx = {
    cwd: '/work', hasUI: true, signal: agent.signal,
    get modelRegistry() {
      if (!assess) assert.fail('unexpected reviewer');
      return {};
    },
    ui: {
      setStatus() {},
      select: async () => 'Ask me for approval',
      confirm: async (title, message, options) => {
        prompts.push({ title, message, options });
        return true;
      },
    },
  };
  const pi = {
    on(name, fn) { hooks[name] = fn; },
    registerCommand(name, spec) { commands[name] = spec.handler; },
    getAllTools: () => tools,
  };
  const { approvalSignal, approvalMode } = registerPermissions(pi, configFile);
  let rev = 1;
  registerToolGate(pi, { adapterPath, configFile, approvalSignal, approvalMode, assess,
    evidence: () => ({ userRequest, recentTools: [] }), revision: () => rev, workspace: p => p });
  hooks.session_start({}, ctx);
  return {
    ctx, prompts, executed, tools, tool, agent, configFile,
    manual: () => commands.permissions('', ctx),
    advance: () => rev++,
    configure: (...externalProviders) => writeFile(configFile, JSON.stringify({ externalProviders })),
    async dispatch(event = call()) {
      const result = await hooks.tool_call(event, ctx);
      if (result?.block) return false;
      executed.push(event);
      return true;
    },
  };
}

test('unannotated user extension requires one explicit human confirmation per invocation in either mode', async t => {
  const f = await fixture(t);
  assert.equal(await f.dispatch(), true);
  await f.manual();
  assert.equal(await f.dispatch(call('c2')), true);
  assert.equal(f.prompts.length, 2);
  const { message, options } = f.prompts[0];
  for (const text of ['Outside the sandbox', provider.path, '/work', 'hello']) assert.ok(message.includes(text));
  assert.doesNotMatch(message, /callId|parentCallId/);
  assert.equal(options.timeout, 90000);
  assert.throws(() => { f.executed[0].input.items[0].text = 'changed'; }, TypeError);
  assert.equal(f.executed.length, 2);
});

test('RPC confirmation presents formatted file details without changing dispatch arguments', async t => {
  const f = await fixture(t);
  f.ctx.mode = 'rpc';
  f.tool.name = 'read_pdf';
  const input = { path: 'paper.pdf', pages: '2-5', mode: 'text' };
  const original = structuredClone(input);
  assert.equal(await f.dispatch({ ...call('pdf', 'read_pdf'), input }), true);
  assert.ok(f.prompts[0].message.includes('**File:** `paper.pdf`'));
  assert.ok(f.prompts[0].message.includes('| Pages | `2-5` |'));
  assert.deepEqual(f.executed[0].input, original);
});

test('Codemode dispatch is not a grant for its nested calls; denial never invokes the handler', async t => {
  const f = await fixture(t);
  assert.equal(await f.dispatch(call('parent', 'codemode')), true);
  let prompt;
  f.ctx.ui.confirm = async (_, message) => { prompt = message; return false; };
  assert.equal(await f.dispatch({ ...call('parent/1'), parentToolCallId: 'parent' }), false);
  assert.match(prompt, /Outside the sandbox/);
  assert.doesNotMatch(prompt, /parentCallId/);
  assert.equal(await f.dispatch(), false);
  assert.deepEqual(f.executed.map(e => e.toolName), ['codemode']);
});

test('no UI, dismissal, dialog errors, ambiguous or non-user provenance all fail closed', async t => {
  const f = await fixture(t);
  f.ctx.hasUI = false;
  assert.equal(await f.dispatch(), false);
  f.ctx.hasUI = true;
  f.ctx.ui.confirm = async () => undefined;
  assert.equal(await f.dispatch(), false);
  f.ctx.ui.confirm = async () => { throw new Error('unavailable'); };
  assert.equal(await f.dispatch(), false);
  f.ctx.ui.confirm = async () => true;
  f.tools.push({ ...f.tool });
  assert.equal(await f.dispatch(), false);
  f.tools.pop();
  for (const scope of ['project', 'temporary', undefined]) {
    f.tool.sourceInfo.scope = scope;
    assert.equal(await f.dispatch(), false);
  }
  assert.deepEqual(f.executed, []);
});

test('sandbox adapters bypass external review; other implementations cannot borrow privileged names', async t => {
  const f = await fixture(t);
  await writeFile(f.configFile, 'invalid');
  for (const name of ['read', 'write', 'edit', 'bash']) {
    f.tool.name = name;
    f.tool.sourceInfo.path = adapterPath;
    assert.equal(await f.dispatch(call('id', name)), true);
    f.tool.sourceInfo.path = provider.path;
    assert.equal(await f.dispatch(call('id', name)), false);
  }
  f.tools.pop();
  for (const name of ['codemode', 'ls', 'find', 'grep', 'powershell', 'tool_search']) {
    f.tool.name = name;
    assert.equal(await f.dispatch(call('id', name)), false);
  }
  assert.deepEqual(f.prompts, []);
});

test('hints require exact provider opt-in; modes, disabled tools and invalid policy take precedence', async t => {
  const f = await fixture(t);
  f.tool.annotations = { readOnlyHint: true };
  f.ctx.hasUI = false;
  assert.equal(await f.dispatch(), false);
  await f.configure({ ...provider, path: '/other/demo.ts', mode: 'approve' });
  assert.equal(await f.dispatch(), false);
  await f.configure({ ...provider, source: 'npm:other', mode: 'approve' });
  assert.equal(await f.dispatch(), false);
  await f.configure(provider);
  assert.equal(await f.dispatch(), true);
  await f.configure({ ...provider, mode: 'approve', tools: { demo: { mode: 'prompt' } } });
  assert.equal(await f.dispatch(), false);
  f.ctx.hasUI = true;
  for (const settings of [
    { mode: 'invalid' }, { enabled: false, mode: 'approve' },
    { mode: 'approve', tools: { demo: { enabled: false } } },
  ]) {
    await f.configure({ ...provider, ...settings });
    assert.equal(await f.dispatch(), false);
  }
  await f.configure(provider, provider);
  assert.equal(await f.dispatch(), false);
  await writeFile(f.configFile, '{');
  assert.equal(await f.dispatch(), false);
  assert.deepEqual(f.prompts, []);
});

test('eligible nested calls use only Guardian; denials and malformed results are final', async t => {
  const reviews = [];
  let verdict = 'allow';
  const f = await fixture(t, async (_, review) => {
    reviews.push(review);
    return verdict;
  });
  f.tool.name = 'fetch_content';
  f.tool.sourceInfo.source = 'npm:pi-web-access';
  f.tool.description = 'Retrieve web content';
  f.tool.parameters = { type: 'object', properties: { url: { type: 'string' } } };
  const dispatch = () => f.dispatch({ ...call('p/1', 'fetch_content'), parentToolCallId: 'p',
    input: { url: 'https://example.com/' } });
  assert.equal(await dispatch(), true);
  assert.equal(reviews[0].external.call.parentCallId, 'p');
  assert.equal(reviews[0].external.call.arguments.url, 'https://example.com/');
  for (verdict of ['deny', undefined, 'unexpected']) assert.equal(await dispatch(), false);
  assert.equal(f.prompts.length, 0);
  assert.equal(f.executed.length, 1);
  for (verdict of [null, 'human']) assert.equal(await dispatch(), true);
  assert.equal(f.prompts.length, 2);
  f.ctx.hasUI = false;
  assert.equal(await dispatch(), false);
  f.ctx.hasUI = true;
  const count = reviews.length;
  await f.manual();
  assert.equal(await dispatch(), true);
  assert.equal(reviews.length, count);
  assert.equal(f.prompts.length, 3);
});

test('only the installed PDF identity or configured provider is eligible; missing evidence goes to UI', async t => {
  for (const raw of ['Read demo.pdf', '']) {
    let reviews = 0;
    const f = await fixture(t, async () => { reviews++; return 'allow'; }, raw);
    f.tool.name = 'read_pdf';
    f.tool.description = 'Read a local document';
    f.tool.parameters = { type: 'object', properties: {} };
    const dispatch = () => f.dispatch(call('pdf', 'read_pdf'));
    await dispatch();
    assert.equal(reviews, 0);
    await f.configure({ ...provider, guardian: true });
    await dispatch();
    f.tool.sourceInfo.path = resolve(f.configFile, '../extensions/read-pdf/index.ts');
    await dispatch();
    assert.equal(reviews, raw ? 2 : 0);
    assert.equal(f.prompts.length, raw ? 1 : 3);
  }
});

test('changing schema while Guardian is reviewing revokes consent', async t => {
  const f = await fixture(t, async () => {
    f.tool.parameters.properties.changed = { type: 'string' };
    return 'allow';
  });
  f.tool.description = 'Example';
  f.tool.parameters = { type: 'object', properties: {} };
  await f.configure({ ...provider, guardian: true });
  assert.equal(await f.dispatch(), false);
  assert.equal(f.executed.length, 0);
});

test('PDF and web tools still require review, even under provider preapproval', async t => {
  const f = await fixture(t);
  f.tool.name = 'read_pdf';
  await f.configure({ ...provider, mode: 'approve' });
  assert.equal(await f.dispatch(call('pdf', 'read_pdf')), true);
  f.tool.sourceInfo.source = 'npm:pi-web-access';
  await f.configure({ ...f.tool.sourceInfo, mode: 'approve' });
  for (const name of ['web_search', 'fetch_content', 'source_check', 'get_search_content', 'web_enable']) {
    f.tool.name = name;
    assert.equal(await f.dispatch(call('web', name)), true);
  }
  assert.equal(f.prompts.length, 6);
});

test('stale consent cannot survive a change of arguments, call, scope, policy, session or mode', async t => {
  for (const change of [
    (_, e) => { e.input.items[0].text = 'edited'; },
    (_, e) => { e.toolCallId = 'different'; },
    f => { f.tool.sourceInfo.path = '/other/demo.ts'; },
    f => { f.ctx.cwd = '/other'; },
    f => f.configure({ ...provider, enabled: false }),
    f => f.advance(), f => f.agent.abort(), f => f.manual(),
  ]) {
    const f = await fixture(t);
    const event = call();
    f.ctx.ui.confirm = async () => { await change(f, event); return true; };
    assert.equal(await f.dispatch(event), false);
    assert.deepEqual(f.executed, []);
  }
});

test('parallel calls have separate serialized decisions, without reusing consent', async t => {
  const f = await fixture(t);
  let active = 0, peak = 0;
  f.ctx.ui.confirm = async (_, message) => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return message.includes('**File:** `approved`');
  };
  f.tool.name = 'read_pdf';
  const results = await Promise.all(['approved', 'denied'].map(id =>
    f.dispatch({ ...call(id, 'read_pdf'), input: { path: id } })));
  assert.equal(peak, 1);
  assert.deepEqual(results, [true, false]);
  assert.deepEqual(f.executed.map(e => e.toolCallId), ['approved']);
});

test('non-JSON and oversized input is blocked instead of reviewing a partial view', async t => {
  const f = await fixture(t);
  for (const input of [{ arg: undefined }, { arg: NaN }, { arg: 'x'.repeat(12000) },
    { get arg() { return 1; } }, { arg: new Date() }]) {
    assert.equal(await f.dispatch({ ...call(), input }), false);
  }
  assert.deepEqual(f.prompts, []);
});
