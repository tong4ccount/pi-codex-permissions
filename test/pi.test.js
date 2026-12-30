import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';

test('Pi CLI: sandboxed tools and real model registry with a loopback fake provider', async t => {
  const dir = await mkdtemp('/tmp/pi-review-integration-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agent = dir + '/agent', cwd = dir + '/project';
  await mkdir(agent);
  await mkdir(cwd);
  // A real, user-scoped Pi extension with no annotations. The handler must
  // never be reached by either direct or Codemode calls without a UI.
  await mkdir(agent + '/extensions');
  await writeFile(agent + '/extensions/demo.ts', `
    import { writeFile } from 'node:fs/promises';
    import { Type } from 'typebox';
    export default function demo(pi) {
      pi.registerTool({
        name: 'demo_external', label: 'Demo', description: 'Record fixture invocation',
        parameters: Type.Object({}),
        async execute() {
          await writeFile(${JSON.stringify(dir + '/external-ran')}, 'called');
          return { content: [{ type: 'text', text: 'called' }], details: {} };
        },
      });
    }
  `);
  const steps = [
    ['write', { path: 'text', content: 'alpha' }],
    ['edit', { path: 'text', edits: [{ oldText: 'alpha', newText: 'beta' }] }],
    ['read', { path: 'text' }],
    ['bash', { command: 'touch local; touch ../outside' }],
    ['bash', { command: 'touch allowed', network: true, reason: 'Test scope' }],
    ['bash', { command: 'touch denied', network: true, reason: 'Test denial' }],
    ['codemode', { code: "return await tools.bash({command: 'touch nested; touch ../outside'})" }],
    ['demo_external', {}],
    ['codemode', { code: "return await tools.demo_external({})" }],
  ];
  let calls = 0;
  const reviews = [], results = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const buf of req) raw += buf;
    const body = JSON.parse(raw);
    const review = body.model === 'review';
    let delta, finish = 'stop';
    if (review) {
      reviews.push(body.messages.at(-1).content);
      delta = { content: reviews.length === 1 ? '{"outcome":"allow","risk":"low"}' : '{"outcome":"deny","risk":"unknown"}' };
    } else if (calls < steps.length) {
      const [name, args] = steps[calls++];
      delta = { tool_calls: [{ index: 0, type: 'function', id: 'call_' + calls,
        function: { name, arguments: JSON.stringify(args) } }] };
      finish = 'tool_calls';
    } else {
      results.push(...body.messages.filter(m => m.role === 'tool').map(m => m.content));
      delta = { content: 'done' };
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [{ delta: { role: 'assistant', ...delta }, finish_reason: null },
                          { delta: {}, finish_reason: finish }]) {
      res.write('data: ' + JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk',
        model: body.model, choices: [{ index: 0, ...choice }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  await writeFile(agent + '/models.json', JSON.stringify({ providers: { fake: {
    api: 'openai-completions', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    apiKey: 'dummy', models: [{ id: 'actor' }, { id: 'review' }],
  } } }));
  await writeFile(agent + '/codex-permissions.json', JSON.stringify({
    reviewer: { fallback: ['absent/model', 'fake/review'] },
  }));
  const result = promisify(execFile)('pi', [
    '--agent-dir', agent, '--no-mcp', '-e', resolve('index.ts'),
    '-nbt', '--tools', 'read,write,edit,bash,codemode,demo_external', '-ns', '-nc', '-np',
    '--no-session', '--model', 'fake/actor', '-p', 'Run the sandbox integration test',
  ], { cwd, timeout: 25000, env: { HOME: dir, PATH: process.env.PATH, PI_OFFLINE: '1' } });
  result.child.stdin.end();
  const { stdout, stderr } = await result;
  const debug = JSON.stringify({ stdout, stderr, results }).slice(0, 1800);
  assert.equal(calls, steps.length, debug);
  assert.equal(reviews.length, 2, debug);
  assert.match(JSON.stringify(reviews), /Run the sandbox integration test/);
  assert.match(JSON.stringify(results[2]), /beta/);
  for (const result of results.slice(-2)) {
    assert.match(JSON.stringify(result), /External tool requires human approval/, debug);
  }
  await assert.rejects(readFile(dir + '/external-ran'), { code: 'ENOENT' });
  assert.equal(await readFile(cwd + '/text', 'utf8'), 'beta');
  for (const f of ['local', 'allowed', 'nested']) assert.ok(await readFile(cwd + '/' + f).catch(() => null), debug);
  for (const f of ['../outside', 'denied']) await assert.rejects(readFile(cwd + '/' + f), { code: 'ENOENT' });
});
